import { generateKeyPairSync, createVerify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { appCreds, appJwt, installationToken } from "../src/githubapp";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const creds = { appId: "123", installationId: "456", privateKey };

describe("GitHub App auth", () => {
  it("signs a valid RS256 JWT for the app", () => {
    const jwt = appJwt(creds, 1_000_000), [h, p, sig] = jwt.split(".");
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, sig, "base64url")).toBe(true);
    expect(JSON.parse(Buffer.from(p, "base64url").toString())).toMatchObject({ iss: "123", exp: 1_000_540 });
  });
  it("swaps the JWT for an installation token", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ token: "ghs_x" }), { status: 201 }));
    expect(await installationToken(creds, f as any)).toBe("ghs_x");
    expect((f.mock.calls[0] as any)[0]).toContain("/app/installations/456/access_tokens");
  });
  it("fails loudly on a bad response", async () => {
    await expect(installationToken(creds, (async () => new Response("{}", { status: 401 })) as any)).rejects.toThrow("401");
  });
  it("reads credentials from env, with \\n-escaped keys", () => {
    expect(appCreds({ GITHUB_APP_ID: "1", GITHUB_APP_INSTALLATION_ID: "2", GITHUB_APP_PRIVATE_KEY: "a\\nb" } as any)?.privateKey).toBe("a\nb");
    expect(appCreds({} as any)).toBeNull();
  });
});
