#!/usr/bin/env node
// Gmail and Drive for the SMAIL agent. Uses the SMAIL account's tokens from the environment. Run with no arguments for help.
// Env: GOOGLE_SEND_CLIENT_ID/_CLIENT_SECRET/_REFRESH_TOKEN (send mail), GOOGLE_CLIENT_ID/_CLIENT_SECRET/_REFRESH_TOKEN (read mail and Drive, upload to Drive).
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const E = process.env;
async function token(prefix) {
  const id = E[`${prefix}CLIENT_ID`], secret = E[`${prefix}CLIENT_SECRET`], refresh = E[`${prefix}REFRESH_TOKEN`];
  if (!id || !secret || !refresh) throw new Error(`Google access (${prefix}*) is not set up on this server.`);
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: refresh, grant_type: "refresh_token" }) });
  const j = await r.json();
  if (!j.access_token) throw new Error(`Google refused the login: ${j.error_description ?? j.error ?? r.status}`);
  return j.access_token;
}
async function api(prefix, url, init = {}) {
  const r = await fetch(url, { ...init, headers: { authorization: `Bearer ${await token(prefix)}`, ...(init.headers ?? {}) } });
  const text = await r.text();
  if (!r.ok) throw new Error(`Google API ${r.status}: ${text.slice(0, 300)}${r.status === 403 ? " (this account may not have granted that permission yet)" : ""}`);
  return text ? JSON.parse(text) : {};
}
const R = "GOOGLE_", S = "GOOGLE_SEND_";
const b64 = (s) => Buffer.from(s).toString("base64url");
const header = (m, n) => m.payload?.headers?.find((h) => h.name.toLowerCase() === n)?.value ?? "";
function bodyOf(p) {
  if (!p) return "";
  if (p.mimeType === "text/plain" && p.body?.data) return Buffer.from(p.body.data, "base64url").toString("utf8");
  for (const x of p.parts ?? []) { const t = bodyOf(x); if (t) return t; }
  return "";
}

const [cmd, ...a] = process.argv.slice(2);
const flag = (n) => { const i = a.indexOf(`--${n}`); return i >= 0 ? a[i + 1] : undefined; };
const out = (x) => console.log(typeof x === "string" ? x : JSON.stringify(x, null, 2));

try {
  if (cmd === "gmail-send") {
    const [to, subject] = [flag("to"), flag("subject")];
    const body = flag("body-file") ? readFileSync(flag("body-file"), "utf8") : flag("body");
    if (!to || !subject || !body) throw new Error("usage: gmail-send --to a@b.com --subject S (--body TEXT | --body-file FILE) [--cc x] [--bcc y]");
    const raw = [`To: ${to}`, ...(flag("cc") ? [`Cc: ${flag("cc")}`] : []), ...(flag("bcc") ? [`Bcc: ${flag("bcc")}`] : []), `Subject: =?UTF-8?B?${Buffer.from(subject).toString("base64")}?=`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "", body].join("\r\n");
    const j = await api(S, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ raw: b64(raw) }) });
    out(`sent, message id ${j.id}`);
  } else if (cmd === "gmail-search") {
    const q = a[0]; if (!q) throw new Error("usage: gmail-search QUERY [--max 10]");
    const l = await api(R, `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${flag("max") ?? 10}&q=${encodeURIComponent(q)}`);
    const rows = [];
    for (const m of l.messages ?? []) { const d = await api(R, `https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`); rows.push({ id: m.id, from: header(d, "from"), subject: header(d, "subject"), date: header(d, "date"), snippet: d.snippet }); }
    out(rows);
  } else if (cmd === "gmail-read") {
    if (!a[0]) throw new Error("usage: gmail-read MESSAGE_ID");
    const d = await api(R, `https://gmail.googleapis.com/gmail/v1/users/me/messages/${a[0]}?format=full`);
    out({ from: header(d, "from"), to: header(d, "to"), subject: header(d, "subject"), date: header(d, "date"), body: bodyOf(d.payload).slice(0, 20000) });
  } else if (cmd === "drive-search") {
    if (!a[0]) throw new Error("usage: drive-search TEXT [--max 20]");
    const q = `fullText contains '${a[0].replace(/['\\]/g, " ")}' and trashed = false`;
    out((await api(R, `https://www.googleapis.com/drive/v3/files?pageSize=${flag("max") ?? 20}&fields=files(id,name,mimeType,modifiedTime,webViewLink)&q=${encodeURIComponent(q)}`)).files ?? []);
  } else if (cmd === "drive-list") {
    const folder = a[0] && !a[0].startsWith("--") ? a[0] : "root";
    out((await api(R, `https://www.googleapis.com/drive/v3/files?pageSize=100&fields=files(id,name,mimeType,modifiedTime,webViewLink)&q=${encodeURIComponent(`'${folder.replace(/'/g, "")}' in parents and trashed = false`)}`)).files ?? []);
  } else if (cmd === "drive-read") {
    if (!a[0]) throw new Error("usage: drive-read FILE_ID");
    const meta = await api(R, `https://www.googleapis.com/drive/v3/files/${a[0]}?fields=name,mimeType`);
    const OFFICE = { "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "sheet", "application/vnd.ms-excel": "sheet", "text/csv": null, "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "doc", "application/msword": "doc" };
    let id = a[0], temp = false, type = meta.mimeType;
    if (OFFICE[type]) { // Excel and Word files: Google makes a temporary readable copy, we read it, then trash it
      const g = OFFICE[type] === "sheet" ? "application/vnd.google-apps.spreadsheet" : "application/vnd.google-apps.document";
      const copy = await api(R, `https://www.googleapis.com/drive/v3/files/${id}/copy?fields=id`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `tmp-read-${Date.now()}`, mimeType: g }) });
      id = copy.id; temp = true; type = g;
    }
    try {
      const url = type.startsWith("application/vnd.google-apps.")
        ? `https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=${encodeURIComponent(type.includes("spreadsheet") ? "text/csv" : "text/plain")}`
        : `https://www.googleapis.com/drive/v3/files/${id}?alt=media`;
      const r = await fetch(url, { headers: { authorization: `Bearer ${await token(R)}` } });
      if (!r.ok) throw new Error(`Google API ${r.status}`);
      out(((type.includes("spreadsheet") ? "(first sheet only; use drive-download to get every sheet)\n" : "") + (await r.text())).slice(0, 50000));
    } finally { if (temp) await api(R, `https://www.googleapis.com/drive/v3/files/${id}`, { method: "DELETE" }).catch(() => {}); }
  } else if (cmd === "drive-download") {
    if (!a[0] || !a[1]) throw new Error("usage: drive-download FILE_ID DEST_PATH  (saves the original file, e.g. an .xlsx, so you can open it with python or unzip)");
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${a[0]}?alt=media`, { headers: { authorization: `Bearer ${await token(R)}` } });
    if (!r.ok) throw new Error(`Google API ${r.status} (Google Docs/Sheets cannot be downloaded this way: use drive-read)`);
    writeFileSync(a[1], Buffer.from(await r.arrayBuffer())); out({ saved: a[1] });
  } else if (cmd === "drive-upload") {
    const path = a[0]; if (!path) throw new Error("usage: drive-upload FILE [--name NAME] [--folder FOLDER_ID]");
    const name = flag("name") ?? basename(path), data = readFileSync(path);
    const boundary = "smail" + Date.now();
    const convert = { sheet: "application/vnd.google-apps.spreadsheet", doc: "application/vnd.google-apps.document" }[flag("convert") ?? ""];
    if (flag("convert") && !convert) throw new Error("--convert must be sheet (from a CSV) or doc (from text or HTML)");
    const meta = JSON.stringify({ name, ...(convert ? { mimeType: convert } : {}), ...(flag("folder") ? { parents: [flag("folder")] } : {}) });
    const mediaType = flag("convert") === "sheet" ? "text/csv" : flag("convert") === "doc" ? (/^\s*</.test(data.toString("utf8", 0, 200)) ? "text/html" : "text/plain") : "application/octet-stream"; // Google converts by the media type of the upload
    const body = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mediaType}\r\n\r\n`), data, Buffer.from(`\r\n--${boundary}--`)]);
    const j = await api(R, "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink", { method: "POST", headers: { "content-type": `multipart/related; boundary=${boundary}` }, body });
    out(j);
  } else if (cmd === "drive-trash") {
    if (!a[0]) throw new Error("usage: drive-trash FILE_ID  (moves it to the Drive trash; it can be restored for 30 days)");
    out(await api(R, `https://www.googleapis.com/drive/v3/files/${a[0]}?fields=id,name,trashed`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ trashed: true }) }));
  } else {
    out("commands:\n  gmail-send --to X --subject S (--body T | --body-file F) [--cc X] [--bcc X]\n  gmail-search QUERY [--max N]\n  gmail-read MESSAGE_ID\n  drive-search TEXT [--max N]\n  drive-list [FOLDER_ID]\n  drive-read FILE_ID   (Docs, Sheets, Excel, Word, text)\n  drive-download FILE_ID DEST_PATH   (original file, all sheets)\n  drive-upload FILE [--name N] [--folder FOLDER_ID] [--convert sheet|doc]\n  drive-trash FILE_ID");
  }
} catch (e) { console.error("error:", e.message); process.exit(1); }
