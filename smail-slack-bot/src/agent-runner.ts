// The agent runner: a small local service that runs under its OWN OS user (smailagent), so Claude Code with full tools
// cannot read the bot's secrets (GitHub key, Slack tokens, database) and cannot push to GitHub. The bot calls it over 127.0.0.1.
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { AgentError, runAgent } from "./agent";

const run = promisify(execFile);
const token = process.env.RUNNER_TOKEN ?? "";
if (token.length < 24) { console.error("RUNNER_TOKEN is missing or too short."); process.exit(1); }
const workdir = process.env.AGENT_WORKDIR ?? "/opt/smail/agent-workspace";
const staging = process.env.AGENT_STAGING ?? "/opt/smail/agent-staging";
const port = Number(process.env.RUNNER_PORT ?? 3100);
let busy = false;

const authed = (h?: string) => { const a = Buffer.from(h ?? ""), b = Buffer.from(`Bearer ${token}`); return a.length === b.length && timingSafeEqual(a, b); };
const readBody = (req: import("node:http").IncomingMessage) => new Promise<string>((ok, bad) => { let d = ""; req.on("data", (c) => { d += c; if (d.length > 2_000_000) { bad(new Error("too big")); req.destroy(); } }); req.on("end", () => ok(d)); req.on("error", bad); });

createServer(async (req, res) => {
  const send = (code: number, body: object) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (req.method === "GET" && req.url === "/health") return send(200, { ok: true });
  if (req.method !== "POST" || req.url !== "/run") return send(404, { error: "not found" });
  if (!authed(req.headers.authorization)) return send(401, { error: "unauthorized" });
  if (busy) return send(409, { error: "The agent is already working on another task." });
  busy = true;
  try {
    const b = JSON.parse(await readBody(req));
    if (typeof b.prompt !== "string" || !b.prompt.trim()) return send(400, { error: "prompt is required" });
    if (b.syncSite && existsSync(staging)) // a fresh copy of the live website for the agent to edit; symlinks are never copied
      await run("rsync", ["-rt", "--delete", "--exclude=.git", "--exclude=node_modules", `${staging}/`, `${workdir}/site/`]);
    const r = await runAgent({ bin: process.env.CLAUDE_BIN ?? "claude", prompt: b.prompt, sessionId: b.sessionId ?? null, timeoutMs: Number(b.timeoutMs) || undefined, cwd: workdir, system: typeof b.system === "string" ? b.system : undefined });
    send(200, r);
  } catch (e) {
    const err = e instanceof AgentError ? e : new AgentError(e instanceof Error ? e.message : String(e));
    send(500, { error: err.message, kind: err.kind });
  } finally { busy = false; }
}).listen(port, "127.0.0.1", () => console.log(`agent runner on 127.0.0.1:${port}`));
