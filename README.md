# livesync-d1-bucket

A tiny, S3-compatible object-storage endpoint backed by **Cloudflare D1**, built to serve as a self-hosted remote for the **Obsidian Self-hosted LiveSync** plugin (Object Storage / "Journal Sync" mode).

It exists so you can sync a vault on Cloudflare's **Workers Free** plan with **no payment method on file**: when you hit the daily D1 limits, queries simply return errors until the next reset — they never auto-charge. You'd have to deliberately upgrade to the $5/mo Workers Paid plan to incur any cost. That's the whole point versus R2 (which requires enabling billing even though its free tier is $0).

## What it implements

LiveSync's Object Storage backend only uses five S3 operations, so that's all this is:

| S3 operation | Route | Notes |
| --- | --- | --- |
| HeadBucket | `HEAD /{bucket}` | always 200 |
| PutObject | `PUT /{bucket}/{key}` | body split into ~800 KB parts in D1 |
| GetObject | `GET /{bucket}/{key}` | parts reassembled; 404 → `NoSuchKey` |
| ListObjectsV2 | `GET /{bucket}?list-type=2` | `prefix`, `start-after`, `continuation-token`, `max-keys` |
| DeleteObjects (batch) | `POST /{bucket}?delete` | plus single `DELETE /{bucket}/{key}` |

Auth is real **AWS SigV4 verification** (Web Crypto only). The secret is never transmitted; the Worker recomputes the signature and compares. Region/date are read from the request's own credential scope, so any client region works. CORS headers + an `OPTIONS` preflight are returned, so Obsidian mobile works without the plugin's internal-request workaround.

Storage model: object metadata lives in `objects`; bodies live in `object_parts` split into ~800 KB rows (keeps each row under D1's per-row limit and makes the large initial upload safe). Listing reads only the metadata table.

## Deploy

Prereqs: Node 18+ and a Cloudflare account (the free one — no card).

```fish
npm install
npx wrangler login

# 1. Create the D1 database, then paste the printed database_id into wrangler.jsonc
npx wrangler d1 create livesync-bucket

# 2. Apply the schema to the remote DB
npm run db:init

# 3. Set two shared secrets — these are values YOU invent (not Cloudflare keys).
#    Think of them as the username/password LiveSync will use.
npx wrangler secret put S3_ACCESS_KEY_ID
npx wrangler secret put S3_SECRET_ACCESS_KEY

# 4. Deploy
npm run deploy
```

`wrangler deploy` prints your endpoint: `https://livesync-d1-bucket.<your-subdomain>.workers.dev`.

Optional hardening: set `"vars": { "ALLOWED_BUCKETS": "vault" }` in `wrangler.jsonc` to reject any bucket name except the one(s) you list.

Optional: bind a custom domain (e.g. `bucket.phred.xyz`) in the Cloudflare dashboard → Workers → your worker → Settings → Domains & Routes. Either the `workers.dev` URL or a custom domain works.

## Configure LiveSync

In Obsidian → Self-hosted LiveSync → setup wizard (or Remote configuration) → choose **Object Storage (S3/MinIO/R2)** and enter:

| Field | Value |
| --- | --- |
| Endpoint URL | your Worker URL (`https://…workers.dev` or custom domain) |
| Access Key ID | the `S3_ACCESS_KEY_ID` you set |
| Secret Access Key | the `S3_SECRET_ACCESS_KEY` you set |
| Bucket Name | `vault` (anything; must match `ALLOWED_BUCKETS` if you set it) |
| Region | `auto` (any value — it's derived from the request) |
| **Use Path-Style Access** | **ON** ← required; this endpoint is path-style |
| Folder Prefix | optional (e.g. `vault/`) |
| Use Custom HTTP Handler / "Use internal API" | leave **off** (the Worker sends CORS headers). Turn on only if you ever hit a CORS error on mobile. |

Set an **End-to-End Encryption passphrase** and record it exactly — it must be identical on every device, and it's what keeps your notes private in the cloud (a good Vaultwarden entry). Then hit **Test Connection**; it should pass.

### Second device

Easiest path: on the configured device, **Copy setup URI** (exports the whole config + E2EE passphrase as a passphrase-protected `obsidian://` link). On the new device, install the plugin and **Open setup URI**, enter the passphrase, and let it fetch. This avoids any credential/E2EE mismatch.

## Migrating from your existing CouchDB LiveSync

This is a **new, separate remote profile** — not an in-place swap. Recommended:

1. **Back up the vault first** (copy the folder, or zip it).
2. On your **most complete / up-to-date device**, add the Object Storage profile above and let LiveSync initialise it (seed the bucket from this device).
3. Bring other devices in via **Copy setup URI → Open setup URI**, then fetch from remote.
4. Keep your CouchDB profile around as a fallback until you're confident, then retire it.

## Caveats (honest ones)

- **Object Storage mode is experimental** in LiveSync, and it **cannot use the continuous "LiveSync" sync mode** — you'll be on periodic / on-save / on-start sync. Fine for a handful of devices; just not real-time.
- **~100 MB practical ceiling per object.** Workers have 128 MB of memory and the body is buffered to split/reassemble. Journal packs for a text vault are nowhere near this. If you sync a large *media* vault, that single case is genuinely better served by R2 — the one tradeoff you're accepting by avoiding billing.
- **D1 free limits** are roughly 100k row-writes/day, 5M reads/day, 5 GB storage. Normal vault use stays well under; the big initial seed is the main burst. Crucially it **fails closed** — errors, never charges.
- Keep your `S3_SECRET_ACCESS_KEY` safe. Anyone with both invented values can read/write the bucket (but the SigV4 secret is never sent over the wire). Always use the HTTPS endpoint.

## Tests

```fish
npm test        # SigV4 verification vs the real `aws4` reference signer (11 cases)
npm run test:e2e   # full PUT/LIST/GET/DELETE roundtrip + 2 MB part-splitting, on real SQLite
```

The e2e driver runs the actual Worker (`app.fetch`) with `aws4`-signed requests against an in-memory SQLite DB wrapped in a minimal D1 adapter, so it validates routing, S3 XML, storage, and auth together.
