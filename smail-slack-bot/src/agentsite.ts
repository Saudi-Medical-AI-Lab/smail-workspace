import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Config } from "./config";
import type { Db } from "./db";
import * as M from "./messages";
import { newSlug, publishPreview } from "./preview";
import { adminFor, newJobId, type Notifier } from "./worker";

// Website changes made by the agent never go straight to GitHub. The agent edits a plain copy of the site (no git access, no tokens).
// This module, in the bot, turns those edits into a branch and pull request, builds a private preview, and asks a person to Approve.
// The agent may change ANY file except CI workflows; the human approval is the only gate.

const sh = promisify(execFile);
export const stagingDir = () => process.env.AGENT_STAGING ?? "/opt/smail/agent-staging";
export const agentSiteDir = () => join(process.env.AGENT_WORKDIR ?? "/opt/smail/agent-workspace", "site");
const MAX_FILES = 400, MAX_BYTES = 15 * 1024 * 1024;

async function git(args: string[], cwd: string, token?: string) {
  const auth = token ? ["-c", `http.extraheader=Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`] : [];
  return (await sh("git", [...auth, ...args], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 20 * 1024 * 1024 })).stdout;
}

/** A clean copy of the live website in the bot's own folder. The token only ever lives in the bot's git commands. */
export async function refreshStaging(c: Pick<Config, "githubOwner" | "githubRepo" | "githubBranch" | "githubToken">): Promise<void> {
  const dir = stagingDir();
  if (!existsSync(join(dir, ".git"))) {
    await mkdir(dir, { recursive: true });
    await git(["clone", "--depth", "1", "--branch", c.githubBranch, `https://github.com/${c.githubOwner}/${c.githubRepo}.git`, dir], dir, c.githubToken);
    return;
  }
  await git(["fetch", "--depth", "1", "origin", c.githubBranch], dir, c.githubToken);
  await git(["checkout", "-f", "-B", c.githubBranch, "FETCH_HEAD"], dir);
  await git(["clean", "-fdxq"], dir);
}

export interface SiteChange { path: string; status: "added" | "changed" | "removed" }

/** Copy the agent's edits (regular files only, never symlinks) over the staging clone and list what differs from the live site. */
export async function collectChanges(): Promise<SiteChange[]> {
  const site = agentSiteDir(), dir = stagingDir();
  if (!existsSync(site) || !existsSync(join(site, "index.html"))) return []; // nothing to compare, or the copy was wiped: never treat that as "delete everything"
  await sh("rsync", ["-rt", "--delete", "--exclude=.git", "--exclude=node_modules", `${site}/`, `${dir}/`]);
  const out = (await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], dir)).split("\0").filter(Boolean);
  return out.map((l) => ({ path: l.slice(3), status: (l[0] === "?" || l[1] === "?" || l[0] === "A" ? "added" : l[1] === "D" || l[0] === "D" ? "removed" : "changed") as SiteChange["status"] }));
}

export function checkChanges(changes: SiteChange[], dir = stagingDir()): string | null {
  if (changes.length > MAX_FILES) return `The agent changed ${changes.length} files, which is more than I'll put in one review (${MAX_FILES}). Ask it to do the work in smaller steps.`;
  const bad = changes.filter((x) => /^\.github\//.test(x.path) || /(^|\/)\.git(\/|$)/.test(x.path));
  if (bad.length) return `The agent changed files I never publish automatically (${bad.slice(0, 3).map((b) => b.path).join(", ")}). Those have to be changed on GitHub by a person.`;
  let bytes = 0;
  for (const x of changes) if (x.status !== "removed") { try { bytes += statSync(join(dir, x.path)).size; } catch { /* gone */ } }
  return bytes > MAX_BYTES ? `The agent's changes are ${(bytes / 1048576).toFixed(0)} MB, which is too big for one review.` : null;
}

const icon = { added: "added", changed: "edited", removed: "deleted" } as const;
export const reviewItems = (changes: SiteChange[]) => [{
  text: `Website changes by the agent: ${changes.length} file${changes.length === 1 ? "" : "s"}`,
  detail: changes.slice(0, 15).map((x) => `• ${icon[x.status]} \`${x.path}\``).join("\n") + (changes.length > 15 ? `\n…and ${changes.length - 15} more` : ""),
}];

/**
 * Turn the agent's edits into a pull request and a private preview, then post the Approve card.
 * Returns false when the agent changed nothing.
 */
export async function submitAgentSiteChanges(c: Config, db: Db, n: Notifier, o: { channel: string; thread: string; user: string; task: string }): Promise<boolean> {
  const changes = await collectChanges();
  if (!changes.length) { await refreshStaging(c); return false; }
  const problem = checkChanges(changes);
  if (problem) { await refreshStaging(c); throw new Error(problem); }
  const dir = stagingDir();
  const id = newJobId(), branch = `slack/${id}`;
  db.createJob({ id, channel: o.channel, thread_ts: o.thread, requester: o.user, text: `agent: ${o.task}`.slice(0, 500), kind: "edit", skill: "website" });
  const job = db.getJob(id)!;
  try {
    const items = reviewItems(changes);
    const title = `Agent: ${o.task.replace(/\s+/g, " ").slice(0, 80)}`;
    await git(["checkout", "-b", branch], dir);
    await git(["add", "-A"], dir);
    await git(["-c", `user.name=${c.authorName ?? "SMAIL bot"}`, "-c", `user.email=${c.authorEmail ?? "bot@smail.org.sa"}`, "commit", "-q", "-m", title], dir);
    await git(["push", "-q", "origin", `${branch}:${branch}`], dir, c.githubToken);
    const admin = adminFor(c);
    const pr = await admin.openPr(branch, title.slice(0, 120), `Made by the agent in Slack, requested by <@${o.user}>.\n\n${changes.slice(0, 50).map((x) => `- ${icon[x.status]} ${x.path}`).join("\n")}`);
    const slug = newSlug();
    await publishPreview(c.previewRoot, slug, await admin.tarball(branch));
    db.update(id, { state: "awaiting_approval", branch, slug, pr, summary: JSON.stringify(items) });
    db.audit(o.user, "prepared", id, `agent site changes: ${changes.length} files`);
    await n.status(job, M.review(job, items, `${c.previewBaseUrl}/${slug}/`, { dryRun: c.dryRun }));
    return true;
  } catch (e) {
    db.update(id, { state: "failed", error: e instanceof Error ? e.message.slice(0, 300) : "failed" });
    await git(["checkout", "-f", c.githubBranch], dir).catch(() => {});
    throw e;
  } finally { await refreshStaging(c).catch(() => {}); }
}
