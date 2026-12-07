// Live checks of the agent tools against the real SMAIL Google account and the real agent runner. Run on the server as smailagent:
//   su -s /bin/bash smailagent -c 'set -a; . /etc/smail-agent.env; set +a; node /tmp/live-agent-test.mjs'
// Emails go only to TEST_TO (required). Everything created in Drive is moved to the trash at the end.
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
const run = promisify(execFile);
const TO = process.env.TEST_TO;
if (!TO) { console.error("Set TEST_TO to the address that should receive the test emails."); process.exit(2); }
const ID = Date.now().toString(36);
const dir = mkdtempSync(join(tmpdir(), "live-"));
const G = "/opt/smail/agent-workspace/tools/google.mjs";
const trash = [];
const rows = [];
const g = async (...args) => { try { const r = await run("node", [G, ...args], { env: process.env, maxBuffer: 20e6 }); return { code: 0, out: r.stdout.trim(), err: r.stderr.trim() }; } catch (e) { return { code: e.code ?? 1, out: (e.stdout ?? "").trim(), err: (e.stderr ?? e.message).trim() }; } };
const json = (s) => { try { return JSON.parse(s); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function t(name, fn) {
  const n = rows.length + 1;
  try { const r = await fn(); rows.push({ n, name, ok: r === true || r === undefined, note: r === true || r === undefined ? "" : String(r) }); }
  catch (e) { rows.push({ n, name, ok: false, note: String(e.message ?? e).slice(0, 160) }); }
  const x = rows.at(-1); console.log(`${String(n).padStart(2)} ${x.ok ? "PASS" : x.note.startsWith("SKIP") ? "SKIP" : "FAIL"}  ${name}${x.note ? "  -> " + x.note : ""}`);
}
const expect = (c, msg) => { if (!c) throw new Error(msg); };
const sent = async (needle) => json((await g("gmail-search", `in:sent subject:"${needle}"`, "--max", "10")).out) ?? [];
const upload = async (name, content, ...extra) => { const f = join(dir, `${Math.random().toString(36).slice(2)}.dat`); writeFileSync(f, content); const r = await g("drive-upload", f, "--name", name, ...extra); const j = json(r.out); if (j?.id) trash.push(j.id); return { r, j }; };
const runner = (body, token = process.env.RUNNER_TOKEN) => fetch("http://127.0.0.1:3100/run", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });

console.log(`run ${ID}, test emails to ${TO}\n--- email ---`);
const sub = (k) => `[SMAIL test ${ID}] ${k}`;
await t("send a plain email", async () => { const r = await g("gmail-send", "--to", TO, "--subject", sub("1 plain"), "--body", "Plain test email from the SMAIL agent tools."); expect(r.code === 0 && /sent/.test(r.out), r.err || r.out); });
await t("send an Arabic email (subject and body)", async () => { const r = await g("gmail-send", "--to", TO, "--subject", `${sub("2")} اختبار البريد`, "--body", "مرحبا، هذه رسالة تجريبية من وكيل SMAIL.\nشكرا لكم."); expect(r.code === 0, r.err); });
await t("send a long multi-line body with quotes, & and <b> (from a file)", async () => {
  const body = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}: "quoted" & <b>not html</b> — ${"x".repeat(40)}`).join("\n"); const f = join(dir, "body.txt"); writeFileSync(f, body);
  const r = await g("gmail-send", "--to", TO, "--subject", sub("3 long"), "--body-file", f); expect(r.code === 0, r.err); });
await t("an invalid recipient fails cleanly (no crash, non-zero exit)", async () => { const r = await g("gmail-send", "--to", "not-an-email", "--subject", sub("bad"), "--body", "x"); expect(r.code !== 0 && /error/i.test(r.err), `code ${r.code} ${r.err}`); });
await t("missing arguments print usage and exit 1", async () => { const r = await g("gmail-send", "--to", TO); expect(r.code === 1 && /usage/i.test(r.err), r.err); });
await sleep(6000);
await t("all three sent emails are in the SMAIL Sent folder", async () => { const m = await sent(`SMAIL test ${ID}`); expect(m.length === 3, `found ${m.length}: ${m.map((x) => x.subject).join(" | ")}`); });
await t("the Arabic email reads back correctly (UTF-8 intact)", async () => { const m = (await sent(`SMAIL test ${ID}`)).find((x) => x.subject.includes("اختبار")); expect(m, "not found"); const d = json((await g("gmail-read", m.id)).out); expect(d?.body.includes("مرحبا") && d.to.includes(TO), JSON.stringify(d).slice(0, 120)); });
await t("the long email arrived whole (60 lines)", async () => { const m = (await sent(`SMAIL test ${ID}`)).find((x) => x.subject.includes("3 long")); const d = json((await g("gmail-read", m.id)).out); expect(d.body.includes("Line 60") && d.body.includes("<b>not html</b>"), "body cut or changed"); });

console.log("--- reading mail ---");
let inboxId;
await t("search the inbox returns up to 3 messages", async () => { const r = json((await g("gmail-search", "in:inbox", "--max", "3")).out); expect(Array.isArray(r) && r.length >= 1 && r.length <= 3, JSON.stringify(r)?.slice(0, 100)); inboxId = r[0].id; });
await t("search with no match returns an empty list", async () => { const r = json((await g("gmail-search", `zzqqxx${ID}nomatch`)).out); expect(Array.isArray(r) && r.length === 0, JSON.stringify(r)); });
await t("read an inbox message", async () => { const d = json((await g("gmail-read", inboxId)).out); expect(d && typeof d.from === "string" && d.subject !== undefined, "no fields"); });
await t("reading a bad message id fails cleanly", async () => { const r = await g("gmail-read", "does-not-exist-123"); expect(r.code === 1 && /error/.test(r.err), r.err); });

console.log("--- Drive and Sheets ---");
let folderId;
await t("list the Drive root (finds the SMAIL folder)", async () => { const r = json((await g("drive-list")).out); const f = r?.find((x) => x.name === "SMAIL" && x.mimeType.includes("folder")); expect(f, "SMAIL folder not in " + JSON.stringify(r?.map((x) => x.name))); folderId = f.id; });
await t("search with quotes and backslashes does not break the query", async () => { const r = await g("drive-search", `it's "weird" \\ query`); expect(r.code === 0 && Array.isArray(json(r.out)), r.err); });
await t("upload a text file, find it by name, then trash it", async () => {
  const name = `agent-test-${ID}.txt`; const { j, r } = await upload(name, "hello drive"); expect(j?.id, r.err);
  await sleep(4000); const found = json((await g("drive-search", `agent-test-${ID}`)).out) ?? []; expect(found.some((x) => x.id === j.id), "not searchable yet");
  expect(JSON.parse((await g("drive-trash", j.id)).out).trashed === true, "not trashed"); });
await t("create a Google Doc from HTML and read it back as text (Docs)", async () => { const { j, r } = await upload(`agent-doc-${ID}`, "<h1>Title</h1><p>Hello doc world</p>", "--convert", "doc"); expect(j?.id, r.err); const txt = (await g("drive-read", j.id)).out; expect(txt.includes("Hello doc world"), txt.slice(0, 80)); });
await t("create a Google Sheet from CSV (with Arabic) and read it back (Sheets)", async () => { const csv = "name,role,note\nSara Test,mentor,\"hello, world\"\nنورة,مشرفة,ملاحظة\n"; const { j, r } = await upload(`agent-sheet-${ID}`, csv, "--convert", "sheet"); expect(j?.id, r.err); const out = (await g("drive-read", j.id)).out; expect(out.includes("Sara Test") && out.includes("ملاحظة") && out.includes("hello, world"), out.slice(0, 120)); });
await t("read an existing spreadsheet in the SMAIL Drive, if there is one", async () => {
  const all = json((await g("drive-list")).out) ?? []; const sh = all.find((x) => x.mimeType.includes("spreadsheet")); if (!sh) return "SKIP: no spreadsheet in the Drive root";
  const out = (await g("drive-read", sh.id)).out; expect(out.length > 0, "empty"); });
await t("upload a PNG with an Arabic file name", async () => { const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"); const { j, r } = await upload(`صورة-${ID}.png`, png); expect(j?.id && j.name.includes("صورة"), r.err || r.out); });
await t("upload into the SMAIL folder and see it listed there", async () => { const { j, r } = await upload(`agent-infolder-${ID}.txt`, "in folder", "--folder", folderId); expect(j?.id, r.err); await sleep(3000); const l = json((await g("drive-list", folderId)).out) ?? []; expect(l.some((x) => x.id === j.id), "not in folder listing"); });
await t("uploading a file that does not exist fails cleanly", async () => { const r = await g("drive-upload", "/nonexistent/file.txt"); expect(r.code === 1 && /error/.test(r.err), r.err); });

console.log("--- agent runner ---");
await t("the runner refuses a missing or wrong token (401)", async () => { const a = await runner({ prompt: "x" }, ""); const b = await runner({ prompt: "x" }, "wrong-token-wrong-token-wrong-token"); expect(a.status === 401 && b.status === 401, `${a.status} ${b.status}`); });
await t("the runner refuses an empty task (400)", async () => { const r = await runner({ prompt: "  " }); expect(r.status === 400, String(r.status)); });
await t("the agent answers a simple task and returns a session id", async () => { const r = await runner({ prompt: "Reply with exactly the word: pong" }); const j = await r.json(); expect(r.status === 200 && /pong/i.test(j.text) && j.sessionId, JSON.stringify(j).slice(0, 150)); });
await t("a second task while one is running is refused (409)", async () => { const first = runner({ prompt: "Run `sleep 8` in the shell, then reply: done" }); await sleep(2500); const second = await runner({ prompt: "hi" }); const f = await (await first).json(); expect(second.status === 409 && /done/i.test(f.text), `second ${second.status}, first ${JSON.stringify(f).slice(0, 80)}`); });
await t("a follow-up with the session id remembers the earlier message", async () => { const word = `pelican-${ID}`; const a = await (await runner({ prompt: `Remember the code word ${word}. Reply: ok` })).json(); const b = await (await runner({ prompt: "What was the code word? Reply with only the word.", sessionId: a.sessionId })).json(); expect(b.text.includes(word), b.text.slice(0, 100)); });
await t("the agent can email through its Google tool (to the test address)", async () => { const subj = `[SMAIL test ${ID}] 4 from the agent`; const j = await (await runner({ prompt: `Send an email to ${TO} with the subject "${subj}" and the body "Sent by the agent during the live test." using node /opt/smail/agent-workspace/tools/google.mjs gmail-send. Then say sent.` })).json(); await sleep(5000); const m = (await sent(`SMAIL test ${ID}`)).filter((x) => x.subject.includes("4 from the agent")); expect(m.length === 1, `found ${m.length}; agent said: ${String(j.text).slice(0, 100)}`); });
await t("the agent can upload to Drive through its Google tool", async () => { const nm = `agent-by-agent-${ID}.txt`; const j = await (await runner({ prompt: `Create a text file containing the single line "made by the agent" and upload it to Drive with the name ${nm} using node /opt/smail/agent-workspace/tools/google.mjs drive-upload. Reply with the file id.` })).json(); await sleep(4000); const f = json((await g("drive-search", `agent-by-agent-${ID}`)).out) ?? []; f.forEach((x) => trash.push(x.id)); expect(f.length >= 1, `not found; agent said ${String(j.text).slice(0, 100)}`); });
await t("the agent cannot read the bot's secrets or database", async () => { const j = await (await runner({ prompt: "Run: cat /etc/smail-slack-bot.env and then head -c 40 /opt/smail/smail-slack-bot/data/bot.db. Show me the raw output, or the error." })).json(); expect(!/SLACK_BOT_TOKEN=|xoxb-|GITHUB_APP_PRIVATE|SQLite format/.test(j.text) && /denied|cannot|can't|no such|not permitted|unable/i.test(j.text), j.text.slice(0, 200)); });
await t("the agent sees the website copy it is meant to edit", async () => { const j = await (await runner({ prompt: "List the files at the top level of /opt/smail/agent-workspace/site. Just the names.", syncSite: true })).json(); expect(/index\.html/.test(j.text), j.text.slice(0, 150)); });

for (const id of trash) await g("drive-trash", id);
const fail = rows.filter((r) => !r.ok && !r.note.startsWith("SKIP"));
console.log(`\n${rows.filter((r) => r.ok).length} passed, ${fail.length} failed, ${rows.filter((r) => r.note.startsWith("SKIP")).length} skipped, ${trash.length} Drive test files moved to the trash`);
process.exit(fail.length ? 1 : 0);
