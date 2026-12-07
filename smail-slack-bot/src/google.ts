// Read-only Google access for the email and Drive skills. There is deliberately NO send, share, edit or delete here.
// Scopes to grant when creating the OAuth client: gmail.readonly and drive.readonly (nothing else).
export interface MailItem { id: string; from: string; subject: string; date: string; snippet: string; body: string }
export interface DriveItem { id: string; name: string; mimeType: string; modified: string; link: string }
export interface GoogleReader {
  searchMail(query: string, max?: number): Promise<MailItem[]>;
  searchDrive(query: string, max?: number): Promise<DriveItem[]>;
  driveText(id: string): Promise<string>;
}

export interface GoogleConfig { clientId: string; clientSecret: string; refreshToken: string }

const clean = (q: string) => q.replace(/[^\p{L}\p{N}@._\-:"' ]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200);
const strip = (html: string) => html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const b64 = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

function bodyOf(part: any): string {
  if (!part) return "";
  if (part.mimeType === "text/plain" && part.body?.data) return b64(part.body.data);
  for (const p of part.parts ?? []) { const t = bodyOf(p); if (t) return t; }
  if (part.mimeType === "text/html" && part.body?.data) return strip(b64(part.body.data));
  return "";
}

/** Real reader over Google's REST APIs. NOT yet checked against a live account: verify with the first real run. */
export function makeGoogleReader(cfg: GoogleConfig, doFetch: typeof fetch = fetch): GoogleReader {
  let token = ""; let expires = 0;
  async function access(): Promise<string> {
    if (token && Date.now() < expires - 60_000) return token;
    const r = await doFetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: cfg.refreshToken, grant_type: "refresh_token" }) });
    const j = (await r.json()) as any;
    if (!j.access_token) throw new Error("Google sign-in failed. The saved Google login may have expired.");
    token = j.access_token; expires = Date.now() + (j.expires_in ?? 3000) * 1000; return token;
  }
  const get = async (url: string) => {
    const r = await doFetch(url, { headers: { authorization: `Bearer ${await access()}` } });
    if (!r.ok) throw new Error(`Google answered ${r.status}.`);
    return r;
  };
  return {
    async searchMail(query, max = 5) {
      const list = (await (await get(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${Math.min(max, 10)}&q=${encodeURIComponent(clean(query))}`)).json()) as any;
      const out: MailItem[] = [];
      for (const m of list.messages ?? []) {
        const full = (await (await get(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=full`)).json()) as any;
        const h = (n: string) => (full.payload?.headers ?? []).find((x: any) => x.name?.toLowerCase() === n)?.value ?? "";
        out.push({ id: m.id, from: h("from"), subject: h("subject"), date: h("date"), snippet: full.snippet ?? "", body: bodyOf(full.payload).slice(0, 6000) });
      }
      return out;
    },
    async searchDrive(query, max = 5) {
      const q = `fullText contains '${clean(query).replace(/'/g, " ")}' and trashed = false`;
      const j = (await (await get(`https://www.googleapis.com/drive/v3/files?pageSize=${Math.min(max, 10)}&fields=files(id,name,mimeType,modifiedTime,webViewLink)&q=${encodeURIComponent(q)}`)).json()) as any;
      return (j.files ?? []).map((f: any) => ({ id: f.id, name: f.name, mimeType: f.mimeType, modified: f.modifiedTime, link: f.webViewLink }));
    },
    async driveText(id) {
      const meta = (await (await get(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?fields=mimeType`)).json()) as any;
      const url = String(meta.mimeType).startsWith("application/vnd.google-apps.")
        ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}/export?mimeType=text/plain`
        : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media`;
      return (await (await get(url)).text()).slice(0, 12_000);
    },
  };
}

let reader: GoogleReader | null = null;
export const setGoogle = (r: GoogleReader | null) => { reader = r; };
export function google(env = process.env): GoogleReader {
  if (reader) return reader;
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret, GOOGLE_REFRESH_TOKEN: refreshToken } = env;
  if (!clientId || !clientSecret || !refreshToken) throw new Error("Google access is not set up yet.");
  return (reader = makeGoogleReader({ clientId, clientSecret, refreshToken }));
}
