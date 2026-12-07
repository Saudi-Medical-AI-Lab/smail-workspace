// The ONLY place that can send an email. It sends one plain-text message to one address, with a send-only Google login
// (scope gmail.send: it cannot read, list, edit or delete mail). Everything before it (recipient allow-list, preview,
// a person pressing Approve) lives in the skill. Tests replace this with a fake.
export interface Mail { to: string; subject: string; body: string }
export interface Mailer { send(m: Mail): Promise<string> }
export interface MailerConfig { clientId: string; clientSecret: string; refreshToken: string }

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const wrap76 = (s: string) => s.replace(/(.{76})/g, "$1\r\n");

/** RFC 5322 message, UTF-8 safe (Arabic subjects and bodies), with no way to add extra headers. */
export function buildRaw(m: Mail): string {
  if (/[\r\n]/.test(m.to) || /[\r\n]/.test(m.subject)) throw new Error("Line breaks are not allowed in the recipient or subject.");
  const lines = [
    `To: ${m.to}`,
    `Subject: =?UTF-8?B?${Buffer.from(m.subject, "utf8").toString("base64")}?=`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(Buffer.from(m.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64")),
  ];
  return b64url(Buffer.from(lines.join("\r\n"), "utf8"));
}

export function makeGmailSender(cfg: MailerConfig, doFetch: typeof fetch = fetch): Mailer {
  let token = ""; let expires = 0;
  async function access(): Promise<string> {
    if (token && Date.now() < expires - 60_000) return token;
    const r = await doFetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: cfg.refreshToken, grant_type: "refresh_token" }) });
    const j = (await r.json()) as any;
    if (!j.access_token) throw new Error("Google sign-in for sending failed. The saved login may have expired.");
    token = j.access_token; expires = Date.now() + (j.expires_in ?? 3000) * 1000; return token;
  }
  return {
    async send(m) {
      const r = await doFetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", { method: "POST", headers: { authorization: `Bearer ${await access()}`, "content-type": "application/json" }, body: JSON.stringify({ raw: buildRaw(m) }) });
      if (!r.ok) throw new Error(`Gmail refused the message (${r.status}).`);
      return String(((await r.json()) as any).id ?? "");
    },
  };
}

let fake: Mailer | null = null;
export const setMailer = (m: Mailer | null) => { fake = m; };
export function mailer(env = process.env): Mailer {
  if (fake) return fake;
  const { GOOGLE_SEND_CLIENT_ID: clientId, GOOGLE_SEND_CLIENT_SECRET: clientSecret, GOOGLE_SEND_REFRESH_TOKEN: refreshToken } = env;
  if (!clientId || !clientSecret || !refreshToken) throw new Error("Sending email is not set up yet.");
  return makeGmailSender({ clientId, clientSecret, refreshToken });
}
