// Validates verifySigV4 against the real `aws4` reference signer (the same
// SigV4 the AWS SDK that LiveSync bundles produces). If these pass, a correctly
// configured LiveSync client's requests will authenticate.
import { describe, it, expect, beforeAll } from "vitest";
import aws4 from "aws4";
import { webcrypto } from "node:crypto";
import { verifySigV4, type Creds } from "../src/sigv4";

beforeAll(() => {
    // Provide Web Crypto in the node test env (matches the Workers runtime API).
    // @ts-expect-error assigning global for parity with Workers
    if (!globalThis.crypto) globalThis.crypto = webcrypto;
});

const creds: Creds = { accessKeyId: "AKIATESTKEYID000000", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
const HOST = "livesync-d1-bucket.example.workers.dev";

// Sign with aws4, then build the equivalent fetch Request from whatever aws4 set.
function signedRequest(o: { method: string; path: string; body?: string; region?: string }): Request {
    const opts: any = {
        host: HOST,
        method: o.method,
        path: o.path,
        service: "s3",
        region: o.region ?? "auto",
        headers: {} as Record<string, string>,
        body: o.body,
    };
    aws4.sign(opts, { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey });
    const headers = new Headers();
    for (const [k, v] of Object.entries(opts.headers)) headers.set(k, String(v));
    return new Request(`https://${HOST}${o.path}`, { method: o.method, headers, body: o.body });
}

describe("verifySigV4 vs aws4 reference signer", () => {
    it("accepts a simple GET object", async () => {
        const req = signedRequest({ method: "GET", path: "/vault/journal/1718000000000-pack.json" });
        expect(await verifySigV4(req, creds)).toBe(true);
    });

    it("accepts a PUT with a body", async () => {
        const req = signedRequest({ method: "PUT", path: "/vault/journal/1718000000001-pack.json", body: '{"changes":[1,2,3]}' });
        expect(await verifySigV4(req, creds)).toBe(true);
    });

    it("accepts ListObjectsV2 with prefix + start-after query", async () => {
        const req = signedRequest({ method: "GET", path: "/vault?list-type=2&prefix=journal%2F&start-after=journal%2F1718000000000-pack.json&max-keys=100" });
        expect(await verifySigV4(req, creds)).toBe(true);
    });

    it("accepts a HEAD bucket (HeadBucketCommand)", async () => {
        const req = signedRequest({ method: "HEAD", path: "/vault" });
        expect(await verifySigV4(req, creds)).toBe(true);
    });

    it("accepts a batch DeleteObjects (?delete) POST", async () => {
        const body = '<Delete><Object><Key>journal/old-pack.json</Key></Object></Delete>';
        const req = signedRequest({ method: "POST", path: "/vault?delete", body });
        expect(await verifySigV4(req, creds)).toBe(true);
    });

    it("accepts a key containing spaces and unicode", async () => {
        const req = signedRequest({ method: "GET", path: `/vault/${encodeURIComponent("notes/a file ümlaut.md")}` });
        expect(await verifySigV4(req, creds)).toBe(true);
    });

    it("accepts a non-default region in the credential scope", async () => {
        const req = signedRequest({ method: "GET", path: "/vault/x.json", region: "us-east-1" });
        expect(await verifySigV4(req, creds)).toBe(true);
    });

    it("rejects a tampered path (signature mismatch)", async () => {
        const req = signedRequest({ method: "GET", path: "/vault/journal/1718000000000-pack.json" });
        const tampered = new Request(`https://${HOST}/vault/journal/EVIL-pack.json`, { method: "GET", headers: req.headers });
        expect(await verifySigV4(tampered, creds)).toBe(false);
    });

    it("rejects a wrong secret", async () => {
        const req = signedRequest({ method: "GET", path: "/vault/x.json" });
        expect(await verifySigV4(req, { accessKeyId: creds.accessKeyId, secretAccessKey: "the-wrong-secret" })).toBe(false);
    });

    it("rejects a wrong access key id", async () => {
        const req = signedRequest({ method: "GET", path: "/vault/x.json" });
        expect(await verifySigV4(req, { accessKeyId: "DIFFERENT", secretAccessKey: creds.secretAccessKey })).toBe(false);
    });

    it("rejects a request with no Authorization header", async () => {
        const req = new Request(`https://${HOST}/vault/x.json`, { method: "GET" });
        expect(await verifySigV4(req, creds)).toBe(false);
    });
});
