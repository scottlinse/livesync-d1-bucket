-- D1 schema for the LiveSync S3 shim.
-- Apply with:  wrangler d1 execute livesync-bucket --remote --file=./schema.sql

PRAGMA foreign_keys = ON;

-- One row per stored object. Listing reads only this table (cheap).
CREATE TABLE IF NOT EXISTS objects (
    bucket        TEXT    NOT NULL,
    key           TEXT    NOT NULL,
    size          INTEGER NOT NULL,
    etag          TEXT    NOT NULL,
    content_type  TEXT    NOT NULL DEFAULT 'application/octet-stream',
    last_modified INTEGER NOT NULL,            -- epoch milliseconds
    parts         INTEGER NOT NULL DEFAULT 1,  -- number of object_parts rows
    PRIMARY KEY (bucket, key)
);
-- The (bucket, key) primary key is a BINARY-collated index, which serves
-- case-sensitive prefix + start-after range scans and ORDER BY key directly.

-- Object bodies, split into ~800 KB parts so each row stays under D1 limits.
CREATE TABLE IF NOT EXISTS object_parts (
    bucket TEXT    NOT NULL,
    key    TEXT    NOT NULL,
    seq    INTEGER NOT NULL,   -- 0-based part index
    body   BLOB    NOT NULL,
    PRIMARY KEY (bucket, key, seq)
);
