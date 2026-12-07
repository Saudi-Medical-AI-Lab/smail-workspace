import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";

// Agent mode: full Claude Code (shell, files, git, web, any MCP server in the workspace) driven from Slack, with NO approval step.
// Chosen on purpose by the owner. The only fences left are in code: named users only, an explicit "agent:" start, one task at a time,
// a time limit, and secrets are scrubbed from what is posted back to Slack. Replies in the same thread continue the same session.

export const AGENT_PREFIX = /^\s*(agent|claude)\s*:\s*/i;
export const stripAgentPrefix = (t: string) => t.replace(AGENT_PREFIX, "").trim();

/** Slack users allowed to use agent mode: SKILL_USERS_AGENT only. No fallback to other lists, and never a wildcard. */
export const agentUsers = (env = process.env): string[] => (env.SKILL_USERS_AGENT ?? "").split(",").map((s) => s.trim()).filter((s) => /^[UW][A-Z0-9]+$/.test(s));

const SECRET = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g, /xox[abprs]-[A-Za-z0-9-]{10,}/g, /xapp-[A-Za-z0-9-]{10,}/g, /gh[pousr]_[A-Za-z0-9]{20,}/g, /github_pat_[A-Za-z0-9_]{20,}/g,
  /AIza[0-9A-Za-z_-]{30,}/g, /GOCSPX-[A-Za-z0-9_-]{10,}/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b1\/\/[0-9A-Za-z_-]{40,}/g,
];
/** What goes back to Slack: secrets blanked, and no @channel / @here / @user pings. */
export function slackSafe(text: string): string {
  let t = text;
  for (const re of SECRET) t = t.replace(re, "[hidden]");
  return t.replace(/<!(channel|here|everyone)[^>]*>/gi, "@$1 ").replace(/<@([UW][A-Z0-9]+)(\|[^>]*)?>/g, "@$1").replace(/@(channel|here|everyone)\b/gi, "@​$1");
}
/** Slack shows long text badly: cut into readable pieces at line breaks. */
export function chunk(text: string, max = 3500): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out.length ? out : ["(no output)"];
}

export class AgentError extends Error { constructor(msg: string, readonly kind: "auth" | "limit" | "timeout" | "other" = "other") { super(msg); } }

export interface AgentResult { text: string; sessionId: string | null }
export interface AgentOpts { bin: string; prompt: string; sessionId?: string | null; timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv; system?: string }

/** One Claude Code run: every tool allowed, no permission prompts. Returns the final answer and the session id for follow-ups. */
export function runAgent(o: AgentOpts): Promise<AgentResult> {
  const cwd = o.cwd ?? process.env.AGENT_WORKDIR ?? "/opt/smail/agent-workspace";
  mkdirSync(cwd, { recursive: true });
  const args = ["-p", "--output-format", "json", "--permission-mode", "bypassPermissions",
    ...(o.sessionId ? ["--resume", o.sessionId] : []),
    ...(process.env.AGENT_MODEL ? ["--model", process.env.AGENT_MODEL] : []),
    ...(o.system ? ["--append-system-prompt", o.system] : [])];
  return new Promise((resolve, reject) => {
    const child = spawn(o.bin, args, { cwd, env: o.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new AgentError("The task ran out of time and was stopped.", "timeout")); }, o.timeoutMs ?? 15 * 60_000);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => { clearTimeout(timer); reject(new AgentError(e.message)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      let env: any = null;
      try { env = JSON.parse(stdout); } catch { /* not JSON */ }
      const blob = `${stderr} ${typeof env?.result === "string" ? env.result : ""}`.toLowerCase();
      if (code !== 0 || env?.is_error) {
        if (Number(env?.api_error_status) === 401 || /\b401\b|invalid (bearer|authentication)|oauth token|not logged in|authentication_error/.test(blob)) return reject(new AgentError("Claude login expired.", "auth"));
        if (Number(env?.api_error_status) === 429 || /rate limit|usage limit|limit reached|\b429\b|overloaded_error/.test(blob)) return reject(new AgentError("Claude usage limit reached.", "limit"));
        return reject(new AgentError(`Claude exited with code ${code}.`));
      }
      resolve({ text: String(env?.result ?? "").trim() || "(done, with no text output)", sessionId: env?.session_id ?? null });
    });
    child.stdin.end(o.prompt);
  });
}

/** The bot never runs the agent itself: a separate service under another OS user does, so the agent cannot read the bot's secrets or push to GitHub around the approval step. */
export async function callRunner(url: string, token: string, body: { prompt: string; sessionId?: string | null; timeoutMs?: number; syncSite?: boolean }): Promise<AgentResult> {
  let res: Response;
  try {
    res = await fetch(`${url}/run`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ ...body, system: agentSystem() }), signal: AbortSignal.timeout((body.timeoutMs ?? 15 * 60_000) + 30_000) });
  } catch (e) { throw new AgentError(`The agent service is not reachable (${e instanceof Error ? e.message : String(e)}).`); }
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new AgentError(String(j.error ?? `The agent service answered ${res.status}.`), j.kind ?? "other");
  return { text: String(j.text ?? ""), sessionId: j.sessionId ?? null };
}

export const agentSystem = (workdir = process.env.AGENT_WORKDIR ?? "/opt/smail/agent-workspace") =>
  `You are the SMAIL team's agent, running on the SMAIL server and talking to a teammate in Slack. You have full tools: shell, files, git, the web and any MCP servers configured. Work in ${workdir}. ` +
  `EMAIL AND DRIVE: use \`node ${workdir}/tools/google.mjs\` (run it with no arguments to see its commands): it sends email from the SMAIL account, searches and reads Gmail and Drive, and uploads files to Drive. Use it freely when asked. ` +
  `WEBSITE: the website is a git clone in ${workdir}/site. You may change anything in it (pages, styles, scripts, data, images, a full redesign) by editing those files. You have no GitHub access and must not try to publish: when you finish, the bot turns your edits into a private preview and a person approves it before anything goes live, and you will be told so. ` +
  `Do what is asked and verify your work (run it, open it, check it). Reply in short plain text for Slack (no markdown tables or headings: use short bullet lists, and *single asterisks* for bold): what you did, what you found, and anything that needs the person's attention. Do not paste secrets, tokens or key files into your reply.`;
