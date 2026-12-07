import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verifies a webhook signed with the Standard Webhooks scheme (what Recall.ai uses; the same scheme as Svix).
 * Headers: webhook-id / webhook-timestamp / webhook-signature, or the svix-* names. Secret looks like "whsec_...".
 * Rejects old or future timestamps, so a captured request cannot be replayed later.
 */
export function verifyWebhook(headers: Record<string, string | string[] | undefined>, rawBody: string, secret: string, now = Date.now(), toleranceSec = 300): boolean {
  const h = (n: string) => { const v = headers[`webhook-${n}`] ?? headers[`svix-${n}`]; return Array.isArray(v) ? v[0] : v; };
  const id = h("id"), ts = h("timestamp"), sigs = h("signature");
  if (!id || !ts || !sigs || !secret) return false;
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(now / 1000 - t) > toleranceSec) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${ts}.${rawBody}`).digest();
  return sigs.split(" ").some((part) => {
    const [version, sig] = part.split(",");
    if (version !== "v1" || !sig) return false;
    const got = Buffer.from(sig, "base64");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}
