// End-to-end: exercise the real Worker (CORS + SigV4 auth + dispatch + storage +
// S3 XML) by signing requests with aws4 and calling app.fetch(req, env), backed
// by real SQLite (node:sqlite) wrapped in a minimal D1 adapter. Run with:
//   NODE_OPTIONS=--experimental-sqlite npx vitest run test/e2e.test.ts
import { describe, it, expect, beforeAll } from "vitest";
import aws4 from "aws4";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";

let app: any;
let DatabaseSync: any;
let available = true;

const creds = { accessKeyId: "AKIATESTKEYID000000", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
const HOST = "livesync-d1-bucket.example.workers.dev";

// ---- Minimal D1 adapter over node:sqlite ----
class FakeStmt {
    s: any;
    binds: any[] = [];
    constructor(db: any, sql: string) {
        this.s = db.prepare(sql);
    }
    bind(...args: any[]) {
        this.binds = args.map((a) => (a instanceof ArrayBuffer ? Buffer.from(new Uint8Array(a)) : a));
        return this;
    }
    async all() {
        return { results: this.s.all(...this.binds), success: true, meta: {} };
    }
    async first(col?: string) {
        const r = this.s.get(...this.binds);
        if (r == null) return null;
        return col !== undefined ? r[col] : r;
    }
    async run() {
        const info = this.s.run(...this.binds);
        return { success: true, meta: { changes: info.changes } };
    }
}
class FakeD1 {
    db: any;
    constructor(db: any) {
        this.db = db;
    }
    prepare(sql: string) {
        return new FakeStmt(this.db, sql);
    }
    async batch(stmts: FakeStmt[]) {
        const out = [];
        for (const st of stmts) out.push(await st.run());
        return out;
    }
}

let env: any;

beforeAll(async () => {
    // @ts-expect-error parity with Workers runtime
    if (!globalThis.crypto) globalThis.crypto = webcrypto;
    try {
        ({ DatabaseSync } = await import("node:sqlite"));
    } catch {
        available = false;
        return;
    }
    const db = new DatabaseSync(":memory:");
    const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
    db.exec(schema);
    app = (await import("../src/index")).default;
    env = { DB: new FakeD1(db), S3_ACCESS_KEY_ID: creds.accessKeyId, S3_SECRET_ACCESS_KEY: creds.secretAccessKey };
});

function signed(method: string, path: string, body?: Buffer | string): Request {
    const opts: any = { host: HOST, method, path, service: "s3", region: "auto", headers: {}, body };
    aws4.sign(opts, creds);
    const headers = new Headers();
    for (const [k, v] of Object.entries(opts.headers)) headers.set(k, String(v));
    return new Request(`https://${HOST}${path}`, { method, headers, body: body as any });
}

describe("end-to-end S3 roundtrip", () => {
    it("runs the full lifecycle", async () => {
        if (!available) {
            console.warn("node:sqlite unavailable — skipping e2e (run with --experimental-sqlite)");
            return;
        }

        // HeadBucket
        let res = await app.fetch(signed("HEAD", "/vault"), env);
        expect(res.status).toBe(200);

        // PutObject x2
        res = await app.fetch(signed("PUT", "/vault/journal/100-pack.json", '{"n":100}'), env);
        expect(res.status).toBe(200);
        expect(res.headers.get("etag")).toMatch(/^"[0-9a-f]{32}"$/);

        res = await app.fetch(signed("PUT", "/vault/journal/200-pack.json", '{"n":200}'), env);
        expect(res.status).toBe(200);

        // Also a non-journal key, to confirm prefix filtering excludes it
        res = await app.fetch(signed("PUT", "/vault/info/manifest.json", '{"v":1}'), env);
        expect(res.status).toBe(200);

        // ListObjectsV2 with prefix
        res = await app.fetch(signed("GET", "/vault?list-type=2&prefix=journal%2F&max-keys=100"), env);
        expect(res.status).toBe(200);
        const xml = await res.text();
        expect(xml).toContain("<Key>journal/100-pack.json</Key>");
        expect(xml).toContain("<Key>journal/200-pack.json</Key>");
        expect(xml).not.toContain("manifest.json"); // prefix filter works
        expect(xml).toContain("<IsTruncated>false</IsTruncated>");

        // GetObject returns exact bytes
        res = await app.fetch(signed("GET", "/vault/journal/100-pack.json"), env);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('{"n":100}');

        // GetObject 404 for missing key
        res = await app.fetch(signed("GET", "/vault/journal/nope.json"), env);
        expect(res.status).toBe(404);
        expect(await res.text()).toContain("<Code>NoSuchKey</Code>");

        // Batch DeleteObjects
        const delBody = "<Delete><Object><Key>journal/100-pack.json</Key></Object></Delete>";
        res = await app.fetch(signed("POST", "/vault?delete", delBody), env);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain("<Deleted><Key>journal/100-pack.json</Key></Deleted>");

        // Confirm deletion
        res = await app.fetch(signed("GET", "/vault/journal/100-pack.json"), env);
        expect(res.status).toBe(404);
    });

    it("round-trips a large body via part-splitting (> PART_SIZE)", async () => {
        if (!available) return;
        // 2 MB deterministic payload -> 3 parts at 800 KB each
        const big = Buffer.alloc(2_000_000);
        for (let i = 0; i < big.length; i++) big[i] = i % 251;

        let res = await app.fetch(signed("PUT", "/vault/big/blob.bin", big), env);
        expect(res.status).toBe(200);

        res = await app.fetch(signed("GET", "/vault/big/blob.bin"), env);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-length")).toBe(String(big.length));
        const got = Buffer.from(await res.arrayBuffer());
        expect(got.length).toBe(big.length);
        expect(got.equals(big)).toBe(true); // bytes survived split + reassembly
    });

    it("rejects unauthorized requests with 403", async () => {
        if (!available) return;
        const res = await app.fetch(new Request(`https://${HOST}/vault/journal/100-pack.json`), env);
        expect(res.status).toBe(403);
    });

    it("answers CORS preflight with 204", async () => {
        if (!available) return;
        const res = await app.fetch(new Request(`https://${HOST}/vault/x`, { method: "OPTIONS" }), env);
        expect(res.status).toBe(204);
        expect(res.headers.get("access-control-allow-origin")).toBe("*");
    });
});
