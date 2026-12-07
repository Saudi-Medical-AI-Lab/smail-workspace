// Lets the bot act as a GitHub App owned by the SMAIL organization instead of a person's token.
// It signs a short JWT with the app's private key and swaps it for an installation token (valid 1 hour).
import { createSign } from "node:crypto";

export interface AppCreds { appId: string; installationId: string; privateKey: string }

export const appCreds = (env = process.env): AppCreds | null => {
  const { GITHUB_APP_ID: appId, GITHUB_APP_INSTALLATION_ID: installationId, GITHUB_APP_PRIVATE_KEY: key } = env;
  return appId && installationId && key ? { appId, installationId, privateKey: key.replace(/\\n/g, "\n") } : null;
};

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

export function appJwt(c: AppCreds, now = Math.floor(Date.now() / 1000)): string {
  const body = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 60, exp: now + 540, iss: c.appId })}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(c.privateKey, "base64url")}`;
}

export async function installationToken(c: AppCreds, doFetch: typeof fetch = fetch): Promise<string> {
  const r = await doFetch(`https://api.github.com/app/installations/${c.installationId}/access_tokens`, {
    method: "POST", headers: { Authorization: `Bearer ${appJwt(c)}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "smail-slack-bot" },
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.token) throw new Error(`GitHub App token request failed (${r.status})`);
  return j.token as string;
}

/** Keeps `target.githubToken` fresh (renews every 45 minutes). Does nothing without app credentials. */
export async function keepAppTokenFresh(target: { githubToken: string }, doFetch: typeof fetch = fetch): Promise<void> {
  const c = appCreds();
  if (!c) return;
  target.githubToken = await installationToken(c, doFetch);
  setInterval(() => installationToken(c, doFetch).then((t) => { target.githubToken = t; }).catch((e) => console.error("github app token refresh failed:", e.message)), 45 * 60_000).unref();
}
