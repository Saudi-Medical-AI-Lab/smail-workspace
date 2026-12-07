import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_PREFIX, AgentError, agentUsers, chunk, runAgent, slackSafe, stripAgentPrefix } from "../src/agent";

describe("agent mode: who and how it starts", () => {
  it("only named Slack users, from SKILL_USERS_AGENT alone (no fallback, no wildcard)", () => {
    expect(agentUsers({})).toEqual([]);
    expect(agentUsers({ AGENT_USER_IDS: "U1,U2" } as any)).toEqual([]);
    expect(agentUsers({ SKILL_USERS_AGENT: "U1, U2" } as any)).toEqual(["U1", "U2"]);
    expect(agentUsers({ SKILL_USERS_AGENT: "*, everyone, U3" } as any)).toEqual(["U3"]);
  });
  it("starts only with an explicit agent: or claude: prefix", () => {
    expect(AGENT_PREFIX.test("agent: check the server")).toBe(true);
    expect(AGENT_PREFIX.test("Claude: fix the footer")).toBe(true);
    expect(AGENT_PREFIX.test("set banner: hello")).toBe(false);
    expect(AGENT_PREFIX.test("the agent: said no")).toBe(false);
    expect(stripAgentPrefix("agent:   list files")).toBe("list files");
  });
});

describe("agent mode: what goes back to Slack", () => {
  it("hides tokens and keys, and blocks pings", () => {
    const t = slackSafe("key sk-ant-oat01-abcdefghijklmnop and xoxb-1234567890-abcdef and ghs_abcdefghijklmnopqrstuvwx hi <!channel> <@U123ABC> @here\n-----BEGIN PRIVATE KEY-----\nAAA\n-----END PRIVATE KEY-----");
    expect(t).not.toMatch(/sk-ant|xoxb|ghs_|BEGIN PRIVATE|AAA/);
    expect(t).not.toContain("<!channel>"); expect(t).not.toContain("<@U123ABC>"); expect(t).not.toMatch(/@here/);
    expect(t).toContain("[hidden]");
  });
  it("cuts long output into readable pieces at line breaks", () => {
    const long = Array.from({ length: 400 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
    const parts = chunk(long, 1000);
    expect(parts.length).toBeGreaterThan(5);
    expect(parts.every((p) => p.length <= 1000)).toBe(true);
    expect(parts.join("\n")).toContain("line 399");
  });
});

describe("agent mode: running Claude Code", () => {
  const fake = (body: string) => { const d = mkdtempSync(join(tmpdir(), "agent-")); const bin = join(d, "claude"); writeFileSync(bin, `#!/bin/sh\n${body}\n`); chmodSync(bin, 0o755); return { d, bin }; };
  it("runs with every tool allowed, in the workspace, passes the task on stdin, and returns text and session id", async () => {
    const { d, bin } = fake(`echo "$@" > ${"$PWD"}/args.txt\ncat > ${"$PWD"}/in.txt\necho '{"is_error":false,"result":"all done","session_id":"s-1"}'`);
    const r = await runAgent({ bin, prompt: "do the thing", cwd: join(d, "work") });
    expect(r).toEqual({ text: "all done", sessionId: "s-1" });
    expect(readFileSync(join(d, "work", "args.txt"), "utf8")).toMatch(/--permission-mode bypassPermissions/);
    expect(readFileSync(join(d, "work", "in.txt"), "utf8")).toBe("do the thing");
  });
  it("continues the same session when given its id", async () => {
    const { d, bin } = fake(`echo "$@" > $PWD/args.txt\ncat >/dev/null\necho '{"is_error":false,"result":"ok","session_id":"s-1"}'`);
    await runAgent({ bin, prompt: "more", sessionId: "s-1", cwd: join(d, "w") });
    expect(readFileSync(join(d, "w", "args.txt"), "utf8")).toMatch(/--resume s-1/);
  });
  it("tells a login problem, a usage limit and a timeout apart", async () => {
    const mk = (json: string) => fake(`cat >/dev/null\necho '${json}'\nexit 1`);
    const a = mk('{"is_error":true,"api_error_status":401,"result":"x"}');
    await expect(runAgent({ bin: a.bin, prompt: "x", cwd: join(a.d, "w") })).rejects.toMatchObject({ kind: "auth" });
    const l = mk('{"is_error":true,"api_error_status":429,"result":"x"}');
    await expect(runAgent({ bin: l.bin, prompt: "x", cwd: join(l.d, "w") })).rejects.toMatchObject({ kind: "limit" });
    const t = fake("cat >/dev/null\nsleep 5");
    await expect(runAgent({ bin: t.bin, prompt: "x", cwd: join(t.d, "w"), timeoutMs: 300 })).rejects.toBeInstanceOf(AgentError);
  });
});
