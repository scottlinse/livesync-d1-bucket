// Minimal S3 XML helpers: build ListObjectsV2 / DeleteResult / Error responses
// and parse the DeleteObjects request body. Only the fields LiveSync needs.
import type { ListItem } from "./storage";

export function xmlEscape(s: string): string {
    return s
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

function xmlUnescape(s: string): string {
    return s
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, "&");
}

const NS = "http://s3.amazonaws.com/doc/2006-03-01/";

export function listResultXml(o: {
    bucket: string;
    prefix: string;
    maxKeys: number;
    items: ListItem[];
    truncated: boolean;
    next: string | null;
    startAfter: string;
    continuationToken: string;
}): string {
    const contents = o.items
        .map(
            (it) =>
                `<Contents>` +
                `<Key>${xmlEscape(it.key)}</Key>` +
                `<LastModified>${new Date(it.last_modified).toISOString()}</LastModified>` +
                `<ETag>${xmlEscape(it.etag)}</ETag>` +
                `<Size>${it.size}</Size>` +
                `<StorageClass>STANDARD</StorageClass>` +
                `</Contents>`,
        )
        .join("");
    return (
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<ListBucketResult xmlns="${NS}">` +
        `<Name>${xmlEscape(o.bucket)}</Name>` +
        `<Prefix>${xmlEscape(o.prefix)}</Prefix>` +
        `<KeyCount>${o.items.length}</KeyCount>` +
        `<MaxKeys>${o.maxKeys}</MaxKeys>` +
        `<IsTruncated>${o.truncated}</IsTruncated>` +
        (o.continuationToken ? `<ContinuationToken>${xmlEscape(o.continuationToken)}</ContinuationToken>` : "") +
        (o.next ? `<NextContinuationToken>${xmlEscape(o.next)}</NextContinuationToken>` : "") +
        (o.startAfter ? `<StartAfter>${xmlEscape(o.startAfter)}</StartAfter>` : "") +
        contents +
        `</ListBucketResult>`
    );
}

export function parseDeleteKeys(xml: string): string[] {
    const keys: string[] = [];
    const re = /<Key>([\s\S]*?)<\/Key>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) keys.push(xmlUnescape(m[1]));
    return keys;
}

export function deleteResultXml(keys: string[]): string {
    return (
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<DeleteResult xmlns="${NS}">` +
        keys.map((k) => `<Deleted><Key>${xmlEscape(k)}</Key></Deleted>`).join("") +
        `</DeleteResult>`
    );
}

export function errorXml(code: string, message: string, key?: string): string {
    return (
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<Error><Code>${code}</Code><Message>${xmlEscape(message)}</Message>` +
        (key ? `<Key>${xmlEscape(key)}</Key>` : "") +
        `</Error>`
    );
}
