/// <reference types="@cloudflare/workers-types" />
// D1 storage layer for the S3 shim.
// Objects are split into ~800 KB parts so individual D1 rows stay well under
// D1's per-row limit; this also makes the large initial vault upload safe.
// Listing reads only the lightweight `objects` metadata table, so it's cheap.

const PART_SIZE = 800_000; // bytes per object_parts row

export interface ObjMeta {
    bucket: string;
    key: string;
    size: number;
    etag: string;
    contentType: string;
    lastModified: number; // epoch ms
    parts: number;
}

export interface ListItem {
    key: string;
    size: number;
    etag: string;
    last_modified: number;
}

function toBytes(v: unknown): Uint8Array {
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (v instanceof Uint8Array) return v;
    if (ArrayBuffer.isView(v)) {
        const view = v as ArrayBufferView;
        return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    }
    if (Array.isArray(v)) return new Uint8Array(v as number[]);
    if (typeof v === "string") {
        const s = v as string;
        const out = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
        return out;
    }
    return new Uint8Array(0);
}

export async function putObject(db: D1Database, meta: Omit<ObjMeta, "parts">, body: Uint8Array): Promise<number> {
    const numParts = Math.max(1, Math.ceil(body.length / PART_SIZE));
    const stmts: D1PreparedStatement[] = [];
    // Replace any previous parts for this key, then write fresh parts + metadata atomically.
    stmts.push(db.prepare("DELETE FROM object_parts WHERE bucket = ? AND key = ?").bind(meta.bucket, meta.key));
    for (let i = 0; i < numParts; i++) {
        const part = body.subarray(i * PART_SIZE, (i + 1) * PART_SIZE);
        const ab = part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength);
        stmts.push(
            db.prepare("INSERT INTO object_parts (bucket, key, seq, body) VALUES (?, ?, ?, ?)").bind(meta.bucket, meta.key, i, ab),
        );
    }
    stmts.push(
        db
            .prepare(
                `INSERT INTO objects (bucket, key, size, etag, content_type, last_modified, parts)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(bucket, key) DO UPDATE SET
                   size=excluded.size, etag=excluded.etag, content_type=excluded.content_type,
                   last_modified=excluded.last_modified, parts=excluded.parts`,
            )
            .bind(meta.bucket, meta.key, body.length, meta.etag, meta.contentType, meta.lastModified, numParts),
    );
    await db.batch(stmts);
    return numParts;
}

export async function getObjectMeta(db: D1Database, bucket: string, key: string): Promise<ObjMeta | null> {
    const row = await db
        .prepare("SELECT bucket, key, size, etag, content_type, last_modified, parts FROM objects WHERE bucket = ? AND key = ?")
        .bind(bucket, key)
        .first<{ bucket: string; key: string; size: number; etag: string; content_type: string; last_modified: number; parts: number }>();
    if (!row) return null;
    return {
        bucket: row.bucket,
        key: row.key,
        size: row.size,
        etag: row.etag,
        contentType: row.content_type,
        lastModified: row.last_modified,
        parts: row.parts,
    };
}

export async function getObjectBody(db: D1Database, bucket: string, key: string): Promise<Uint8Array | null> {
    const meta = await getObjectMeta(db, bucket, key);
    if (!meta) return null;
    const { results } = await db
        .prepare("SELECT seq, body FROM object_parts WHERE bucket = ? AND key = ? ORDER BY seq")
        .bind(bucket, key)
        .all<{ seq: number; body: unknown }>();
    const chunks = results.map((r) => toBytes(r.body));
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
        out.set(c, off);
        off += c.length;
    }
    return out;
}

export async function deleteObject(db: D1Database, bucket: string, key: string): Promise<void> {
    await db.batch([
        db.prepare("DELETE FROM object_parts WHERE bucket = ? AND key = ?").bind(bucket, key),
        db.prepare("DELETE FROM objects WHERE bucket = ? AND key = ?").bind(bucket, key),
    ]);
}

export async function deleteObjects(db: D1Database, bucket: string, keys: string[]): Promise<void> {
    // Chunk to keep each batch modest.
    for (let i = 0; i < keys.length; i += 50) {
        const slice = keys.slice(i, i + 50);
        const stmts: D1PreparedStatement[] = [];
        for (const key of slice) {
            stmts.push(db.prepare("DELETE FROM object_parts WHERE bucket = ? AND key = ?").bind(bucket, key));
            stmts.push(db.prepare("DELETE FROM objects WHERE bucket = ? AND key = ?").bind(bucket, key));
        }
        if (stmts.length) await db.batch(stmts);
    }
}

export interface ListResult {
    items: ListItem[];
    truncated: boolean;
    next: string | null;
}

// Case-sensitive prefix + start-after using range bounds on the (bucket, key)
// primary key, so SQLite uses the index and ordering is BINARY/exact.
export async function listObjects(
    db: D1Database,
    bucket: string,
    prefix: string,
    after: string,
    maxKeys: number,
): Promise<ListResult> {
    const conds = ["bucket = ?"];
    const binds: (string | number)[] = [bucket];

    if (after && after.length) {
        conds.push("key > ?");
        binds.push(after);
    }
    if (prefix && prefix.length) {
        conds.push("key >= ?");
        binds.push(prefix);
        // Exclusive upper bound: increment the last code unit of the prefix.
        const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
        conds.push("key < ?");
        binds.push(upper);
    }

    const sql = `SELECT key, size, etag, last_modified FROM objects WHERE ${conds.join(" AND ")} ORDER BY key LIMIT ?`;
    binds.push(maxKeys + 1);

    const { results } = await db.prepare(sql).bind(...binds).all<ListItem>();
    const truncated = results.length > maxKeys;
    const items = truncated ? results.slice(0, maxKeys) : results;
    return { items, truncated, next: truncated && items.length ? items[items.length - 1].key : null };
}
