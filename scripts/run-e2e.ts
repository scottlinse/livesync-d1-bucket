// Standalone end-to-end driver. Bundled with esbuild, run with:
//   node --experimental-sqlite /tmp/e2e.mjs
// Exercises the real Worker (app.fetch) with aws4-signed requests, backed by
// real SQLite via a minimal D1 adapter.
import aws4 from "aws4";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import app from "../src/index";

const creds = { accessKeyId: "AKIATESTKEYID000000", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
const HOST = "livesync-d1-bucket.example.workers.dev";

class FakeStmt {
    s: any;
    binds: any[] = [];
    constructor(db: any, sql: string) { this.s = db.prepare(sql); }
    bind(...args: any[]) { this.binds = args.map((a) => (a instanceof ArrayBuffer ? Buffer.from(new Uint8Array(a)) : a)); return this; }
    async all() { return { results: this.s.all(...this.binds), success: true, meta: {} }; }
    async first(col?: string) { const r = this.s.get(...this.binds); if (r == null) return null; return col !== undefined ? r[col] : r; }
    async run() { const info = this.s.run(...this.binds); return { success: true, meta: { changes: info.changes } }; }
}
class FakeD1 {
    db: any;
    constructor(db: any) { this.db = db; }
    prepare(sql: string) { return new FakeStmt(this.db, sql); }
    async batch(stmts: FakeStmt[]) { const out = []; for (const st of stmts) out.push(await st.run()); return out; }
}

function signed(method: string, path: string, body?: Buffer | string): Request {
    const opts: any = { host: HOST, method, path, service: "s3", region: "auto", headers: {}, body };
    aws4.sign(opts, creds);
    const headers = new Headers();
    for (const [k, v] of Object.entries(opts.headers)) headers.set(k, String(v));
    return new Request(`https://${HOST}${path}`, { method, headers, body: body as any });
}

let pass = 0;
function check(name: string, cond: boolean) {
    if (cond) { pass++; console.log("  ok  -", name); }
    else { console.error("  FAIL -", name); process.exitCode = 1; }
}

const db = new DatabaseSync(":memory:");
db.exec(readFileSync(process.env.SCHEMA_PATH ?? "schema.sql", "utf8"));
const env: any = { DB: new FakeD1(db), S3_ACCESS_KEY_ID: creds.accessKeyId, S3_SECRET_ACCESS_KEY: creds.secretAccessKey };

let r = await app.fetch(signed("HEAD", "/vault"), env);
check("HeadBucket -> 200", r.status === 200);

r = await app.fetch(signed("PUT", "/vault/journal/100-pack.json", '{"n":100}'), env);
check("PutObject -> 200", r.status === 200);
check("PutObject returns S3-shaped ETag", /^"[0-9a-f]{32}"$/.test(r.headers.get("etag") || ""));

await app.fetch(signed("PUT", "/vault/journal/200-pack.json", '{"n":200}'), env);
await app.fetch(signed("PUT", "/vault/info/manifest.json", '{"v":1}'), env);

r = await app.fetch(signed("GET", "/vault?list-type=2&prefix=journal%2F&max-keys=100"), env);
let xml = await r.text();
check("ListObjectsV2 -> 200", r.status === 200);
check("List contains key #1", xml.includes("<Key>journal/100-pack.json</Key>"));
check("List contains key #2", xml.includes("<Key>journal/200-pack.json</Key>"));
check("List prefix filter excludes other key", !xml.includes("manifest.json"));
check("List IsTruncated false", xml.includes("<IsTruncated>false</IsTruncated>"));

r = await app.fetch(signed("GET", "/vault/journal/100-pack.json"), env);
check("GetObject -> 200", r.status === 200);
check("GetObject body exact", (await r.text()) === '{"n":100}');

r = await app.fetch(signed("GET", "/vault/journal/nope.json"), env);
check("GetObject missing -> 404 NoSuchKey", r.status === 404 && (await r.text()).includes("NoSuchKey"));

r = await app.fetch(signed("POST", "/vault?delete", "<Delete><Object><Key>journal/100-pack.json</Key></Object></Delete>"), env);
check("DeleteObjects -> 200", r.status === 200 && (await r.text()).includes("<Deleted><Key>journal/100-pack.json</Key></Deleted>"));

r = await app.fetch(signed("GET", "/vault/journal/100-pack.json"), env);
check("Deleted key now 404", r.status === 404);

// Large body -> part splitting
const big = Buffer.alloc(2_000_000);
for (let i = 0; i < big.length; i++) big[i] = i % 251;
r = await app.fetch(signed("PUT", "/vault/big/blob.bin", big), env);
check("Large PUT -> 200", r.status === 200);
r = await app.fetch(signed("GET", "/vault/big/blob.bin"), env);
const got = Buffer.from(await r.arrayBuffer());
check("Large GET content-length", r.headers.get("content-length") === String(big.length));
check("Large body survives split + reassembly", got.length === big.length && got.equals(big));

// Auth + CORS
r = await app.fetch(new Request(`https://${HOST}/vault/journal/200-pack.json`), env);
check("Unauthorized -> 403", r.status === 403);
r = await app.fetch(new Request(`https://${HOST}/vault/x`, { method: "OPTIONS" }), env);
check("CORS preflight -> 204 + ACAO *", r.status === 204 && r.headers.get("access-control-allow-origin") === "*");

console.log(`\n${pass} checks passed`);
