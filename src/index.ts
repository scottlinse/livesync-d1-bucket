/// <reference types="@cloudflare/workers-types" />
import { Hono } from "hono";
import { verifySigV4 } from "./sigv4";
import * as store from "./storage";
import { listResultXml, parseDeleteKeys, deleteResultXml, errorXml } from "./s3";

export interface Env {
    DB: D1Database;
    S3_ACCESS_KEY_ID: string;
    S3_SECRET_ACCESS_KEY: string;
    // Optional: comma-separated allow-list of bucket names. Empty = allow any.
    ALLOWED_BUCKETS?: string;
}

const CORS: Record<string, string> = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,PUT,POST,DELETE,HEAD,OPTIONS",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Expose-Headers": "ETag,Content-Length,Content-Type,Last-Modified,x-amz-request-id",
    "Access-Control-Max-Age": "86400",
};

const XML = { "Content-Type": "application/xml", ...CORS };

function xmlErr(status: number, code: string, message: string, key?: string): Response {
    return new Response(errorXml(code, message, key), { status, headers: XML });
}

// Stable, S3-shaped ETag (SHA-256 prefix). LiveSync does not verify ETags, so we
// avoid an MD5 dependency (Web Crypto has no MD5).
async function etagFor(body: Uint8Array): Promise<string> {
    const h = await crypto.subtle.digest("SHA-256", body as BufferSource);
    const b = new Uint8Array(h);
    let s = "";
    for (let i = 0; i < 16; i++) s += b[i].toString(16).padStart(2, "0");
    return `"${s}"`;
}

const app = new Hono<{ Bindings: Env }>();

// CORS preflight (so Obsidian mobile's webview works without the custom handler).
app.options("*", () => new Response(null, { status: 204, headers: CORS }));

// SigV4 auth on everything else.
app.use("*", async (c, next) => {
    const ok = await verifySigV4(c.req.raw, {
        accessKeyId: c.env.S3_ACCESS_KEY_ID,
        secretAccessKey: c.env.S3_SECRET_ACCESS_KEY,
    });
    if (!ok) return xmlErr(403, "SignatureDoesNotMatch", "The request signature we calculated does not match.");
    await next();
});

// Single S3 path-style dispatcher: /{bucket}/{key...}. Manual parse keeps keys
// with slashes unambiguous and avoids router edge cases.
app.all("*", async (c) => {
    const url = new URL(c.req.url);
    const segs = url.pathname.replace(/^\/+/, "").split("/");
    const bucket = decodeURIComponent(segs[0] ?? "");
    const key = segs.slice(1).map(decodeURIComponent).join("/");
    const method = c.req.method;

    if (!bucket) return xmlErr(400, "InvalidRequest", "Missing bucket in path.");
    const allow = (c.env.ALLOWED_BUCKETS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (allow.length && !allow.includes(bucket)) return xmlErr(404, "NoSuchBucket", "The specified bucket does not exist.");

    // ---- Bucket-level operations (no key) ----
    if (key === "") {
        if (method === "HEAD") return new Response(null, { status: 200, headers: CORS }); // HeadBucket
        if (method === "GET") {
            const prefix = url.searchParams.get("prefix") ?? "";
            const startAfter = url.searchParams.get("start-after") ?? "";
            const continuationToken = url.searchParams.get("continuation-token") ?? "";
            const maxKeys = Math.min(Math.max(parseInt(url.searchParams.get("max-keys") ?? "1000", 10) || 1000, 1), 1000);
            const after = continuationToken || startAfter || "";
            const { items, truncated, next } = await store.listObjects(c.env.DB, bucket, prefix, after, maxKeys);
            return new Response(
                listResultXml({ bucket, prefix, maxKeys, items, truncated, next, startAfter, continuationToken }),
                { status: 200, headers: XML },
            );
        }
        if (method === "POST" && url.searchParams.has("delete")) {
            const keys = parseDeleteKeys(await c.req.text());
            await store.deleteObjects(c.env.DB, bucket, keys);
            return new Response(deleteResultXml(keys), { status: 200, headers: XML });
        }
        return xmlErr(405, "MethodNotAllowed", "Unsupported bucket operation.");
    }

    // ---- Object-level operations ----
    if (method === "GET" || method === "HEAD") {
        const meta = await store.getObjectMeta(c.env.DB, bucket, key);
        if (!meta) {
            return method === "HEAD"
                ? new Response(null, { status: 404, headers: CORS })
                : xmlErr(404, "NoSuchKey", "The specified key does not exist.", key);
        }
        const headers: Record<string, string> = {
            "Content-Type": meta.contentType,
            "Content-Length": String(meta.size),
            ETag: meta.etag,
            "Last-Modified": new Date(meta.lastModified).toUTCString(),
            ...CORS,
        };
        if (method === "HEAD") return new Response(null, { status: 200, headers });
        const body = await store.getObjectBody(c.env.DB, bucket, key);
        return new Response(body as BodyInit, { status: 200, headers });
    }

    if (method === "PUT") {
        const body = new Uint8Array(await c.req.arrayBuffer());
        const etag = await etagFor(body);
        await store.putObject(
            c.env.DB,
            {
                bucket,
                key,
                size: body.length,
                etag,
                contentType: c.req.header("content-type") ?? "application/octet-stream",
                lastModified: Date.now(),
            },
            body,
        );
        return new Response(null, { status: 200, headers: { ETag: etag, ...CORS } });
    }

    if (method === "DELETE") {
        await store.deleteObject(c.env.DB, bucket, key);
        return new Response(null, { status: 204, headers: CORS });
    }

    return xmlErr(405, "MethodNotAllowed", "Unsupported object operation.");
});

export default app;
