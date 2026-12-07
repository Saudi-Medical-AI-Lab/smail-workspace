// One-time sign-in that gives the agent READ-ONLY access to one Google account's Gmail and Drive.
// Run it yourself:  GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npx tsx scripts/google-login.mts
// It opens your browser, you sign in and allow, and it saves the refresh token to ~/smail-secrets/google.env
// (file mode 600). The token is never printed. Scopes: gmail.readonly and drive.readonly, nothing else.
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const id = process.env.GOOGLE_CLIENT_ID, secret = process.env.GOOGLE_CLIENT_SECRET;
if (!id || !secret) { console.error("Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET first."); process.exit(1); }
const SEND = process.env.GOOGLE_MODE === "send"; // "send": send-only login for the SMAIL mailbox; otherwise read-only Gmail and Drive
const AGENT = process.env.GOOGLE_MODE === "agent"; // "agent": read Gmail, read and write Drive, for the agent runner only
const SCOPES = SEND ? ["https://www.googleapis.com/auth/gmail.send"] : AGENT ? ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/drive"] : ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/drive.readonly"];
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const state = randomBytes(16).toString("hex");

const server = createServer(async (req, res) => {
  const u = new URL(req.url ?? "/", "http://127.0.0.1");
  if (u.pathname !== "/callback") { res.writeHead(404).end(); return; }
  if (u.searchParams.get("state") !== state || !u.searchParams.get("code")) { res.writeHead(400).end("Something went wrong. Close this tab and try again."); return; }
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: u.searchParams.get("code")!, client_id: id, client_secret: secret, redirect_uri: `http://127.0.0.1:${(server.address() as any).port}/callback`, grant_type: "authorization_code", code_verifier: verifier }) });
  const j: any = await r.json();
  if (!j.refresh_token) { res.writeHead(500).end("Google did not give a refresh token. Remove the app at myaccount.google.com/permissions and try again."); console.error("No refresh token returned:", j.error ?? ""); server.close(); return; }
  const file = join(homedir(), "smail-secrets", SEND ? "google-send.env" : AGENT ? "google-agent.env" : "google.env");
  const P = SEND ? "GOOGLE_SEND_" : "GOOGLE_";
  writeFileSync(file, `${P}CLIENT_ID=${id}\n${P}CLIENT_SECRET=${secret}\n${P}REFRESH_TOKEN=${j.refresh_token}\n`, { mode: 0o600 }); chmodSync(file, 0o600);
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<h3>Done. You can close this tab.</h3>");
  console.log(`Saved read-only access to ${file}. Scopes granted: ${j.scope}`);
  server.close();
});
server.listen(0, "127.0.0.1", () => {
  const port = (server.address() as any).port;
  const url = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({ client_id: id, redirect_uri: `http://127.0.0.1:${port}/callback`, response_type: "code", scope: SCOPES.join(" "),
    access_type: "offline", prompt: "consent", state, code_challenge: challenge, code_challenge_method: "S256" });
  console.log("Opening your browser. If it does not open, paste this address into it:\n" + url);
  execFile("open", [url], () => {});
});
