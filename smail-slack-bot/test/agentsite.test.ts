import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkChanges, collectChanges, reviewItems } from "../src/agentsite";

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd });
let root: string, staging: string, site: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agentsite-"));
  staging = join(root, "staging"); site = join(root, "work", "site");
  mkdirSync(staging, { recursive: true }); mkdirSync(site, { recursive: true });
  git(staging, "init", "-q"); writeFileSync(join(staging, "index.html"), "<h1>Home</h1>"); writeFileSync(join(staging, "about.html"), "About"); git(staging, "add", "-A"); git(staging, "commit", "-q", "-m", "init");
  execFileSync("rsync", ["-rt", `${staging}/`, `${site}/`, "--exclude=.git"]);
  process.env.AGENT_STAGING = staging; process.env.AGENT_WORKDIR = join(root, "work");
});
afterEach(() => { delete process.env.AGENT_STAGING; delete process.env.AGENT_WORKDIR; rmSync(root, { recursive: true, force: true }); });

describe("agent website edits become a reviewable change", () => {
  it("lists edited, added and deleted files, and nothing when nothing changed", async () => {
    expect(await collectChanges()).toEqual([]);
    writeFileSync(join(site, "index.html"), "<h1>New home</h1>"); writeFileSync(join(site, "new.html"), "new"); rmSync(join(site, "about.html"));
    const got = await collectChanges();
    expect(got).toEqual(expect.arrayContaining([{ path: "index.html", status: "changed" }, { path: "new.html", status: "added" }, { path: "about.html", status: "removed" }]));
    expect(got).toHaveLength(3);
  });
  it("never copies symlinks, so the agent cannot smuggle a server file into the repo", async () => {
    symlinkSync("/etc/passwd", join(site, "passwd.txt"));
    expect(await collectChanges()).toEqual([]);
  });
  it("a wiped or missing site copy is never read as 'delete everything'", async () => {
    rmSync(site, { recursive: true, force: true }); mkdirSync(site, { recursive: true });
    expect(await collectChanges()).toEqual([]);
    expect((execFileSync("git", ["status", "--porcelain"], { cwd: staging })).toString()).toBe("");
  });
  it("refuses CI workflow changes, huge reviews and oversized files", () => {
    expect(checkChanges([{ path: ".github/workflows/x.yml", status: "added" }])).toMatch(/GitHub by a person/);
    expect(checkChanges(Array.from({ length: 401 }, (_, i) => ({ path: `p${i}.html`, status: "added" as const })))).toMatch(/smaller steps/);
    writeFileSync(join(staging, "big.bin"), Buffer.alloc(16 * 1024 * 1024));
    expect(checkChanges([{ path: "big.bin", status: "added" }], staging)).toMatch(/too big/);
    expect(checkChanges([{ path: "index.html", status: "changed" }], staging)).toBeNull();
  });
  it("the review card says what changed in plain words", () => {
    const [it] = reviewItems([{ path: "index.html", status: "changed" }, { path: "a.css", status: "added" }]);
    expect(it.text).toBe("Website changes by the agent: 2 files");
    expect(it.detail).toContain("edited `index.html`"); expect(it.detail).toContain("added `a.css`");
  });
});
