// AWS Signature Version 4 verification, S3-flavoured, using Web Crypto only.
// Verifies that the caller possesses the shared secret WITHOUT the secret ever
// being transmitted. We read the value of `x-amz-content-sha256` as the hashed
// payload (so UNSIGNED-PAYLOAD streaming uploads work), and we derive the region
// and date from the request's own Credential scope so any client region works.

const enc = new TextEncoder();

export interface Creds {
    accessKeyId: string;
    secretAccessKey: string;
}

function hex(buf: ArrayBuffer): string {
    const b = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, "0");
    return s;
}

async function sha256Hex(data: string): Promise<string> {
    return hex(await crypto.subtle.digest("SHA-256", enc.encode(data)));
}

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
    const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return crypto.subtle.sign("HMAC", k, enc.encode(data));
}

// RFC 3986 percent-encoding over UTF-8 bytes. AWS keeps `/` literal in the path.
function uriEncode(input: string, encodeSlash: boolean): string {
    const bytes = enc.encode(input);
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        const unreserved =
            (b >= 0x41 && b <= 0x5a) || // A-Z
            (b >= 0x61 && b <= 0x7a) || // a-z
            (b >= 0x30 && b <= 0x39) || // 0-9
            b === 0x2d || b === 0x2e || b === 0x5f || b === 0x7e; // - . _ ~
        if (unreserved) out += String.fromCharCode(b);
        else if (b === 0x2f && !encodeSlash) out += "/";
        else out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
    }
    return out;
}

function timingSafeEqual(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let r = 0;
    for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return r === 0;
}

interface ParsedAuth {
    accessKeyId: string;
    date: string;
    region: string;
    service: string;
    signedHeaders: string[];
    signature: string;
}

function parseAuthHeader(h: string): ParsedAuth | null {
    if (!h.startsWith("AWS4-HMAC-SHA256")) return null;
    const m = h.match(/Credential=([^,]+),\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-fA-F]+)/);
    if (!m) return null;
    const cred = m[1].split("/");
    if (cred.length < 5) return null;
    return {
        accessKeyId: cred[0],
        date: cred[1],
        region: cred[2],
        service: cred[3],
        signedHeaders: m[2].split(";").map((s) => s.trim().toLowerCase()),
        signature: m[3].toLowerCase(),
    };
}

export async function verifySigV4(request: Request, creds: Creds): Promise<boolean> {
    const authHeader = request.headers.get("authorization");
    if (!authHeader) return false;
    const parsed = parseAuthHeader(authHeader);
    if (!parsed) return false;
    if (!timingSafeEqual(parsed.accessKeyId, creds.accessKeyId)) return false;

    const amzDate = request.headers.get("x-amz-date");
    if (!amzDate) return false;

    const url = new URL(request.url);

    // CanonicalHeaders + SignedHeaders (in the exact order the client signed)
    const canonicalHeaders = parsed.signedHeaders
        .map((name) => {
            const value = name === "host" ? request.headers.get("host") ?? url.host : request.headers.get(name);
            return `${name}:${(value ?? "").trim().replace(/\s+/g, " ")}\n`;
        })
        .join("");
    const signedHeaders = parsed.signedHeaders.join(";");

    // Hashed payload: use the header value verbatim (UNSIGNED-PAYLOAD or a hex hash).
    const payloadHash = request.headers.get("x-amz-content-sha256") ?? "UNSIGNED-PAYLOAD";

    // CanonicalQueryString: encode keys & values, then sort by encoded key (then value).
    const params = [...url.searchParams.entries()]
        .map(([k, v]) => [uriEncode(k, true), uriEncode(v, true)] as [string, string])
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    const canonicalQuery = params.map(([k, v]) => `${k}=${v}`).join("&");

    // CanonicalURI: S3 encodes the path once and keeps slashes literal.
    const canonicalUri = uriEncode(decodeURIComponent(url.pathname), false);

    const canonicalRequest = [
        request.method.toUpperCase(),
        canonicalUri,
        canonicalQuery,
        canonicalHeaders,
        signedHeaders,
        payloadHash,
    ].join("\n");

    const scope = `${parsed.date}/${parsed.region}/${parsed.service}/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");

    const kDate = await hmac(enc.encode("AWS4" + creds.secretAccessKey), parsed.date);
    const kRegion = await hmac(kDate, parsed.region);
    const kService = await hmac(kRegion, parsed.service);
    const kSigning = await hmac(kService, "aws4_request");
    const signature = hex(await hmac(kSigning, stringToSign));

    return timingSafeEqual(signature, parsed.signature);
}
