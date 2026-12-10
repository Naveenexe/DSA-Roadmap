## What and why
Store a block of text and share it by link.

## How it works
These are illustrative design assumptions, not any company's actual internals.

**Requirements:** create, read, expiry, size limit.

**Estimates (assumed):** 1 million pastes a day x 10 KB = about 10 GB a day.

**API:** `POST /pastes`, `GET /pastes/{key}`.

**Data model:** metadata `(key, storage_path, expires_at, visibility)`; text in object storage.

**Deep dive:** Generate keys like a URL shortener. Cache popular pastes. Check expiry on read and delete old data with a background job.

```mermaid
flowchart LR
    U[User] --> A[App]
    A --> D[(Metadata DB)]
    A --> S[(Object storage)]
    A --> C[(Cache)]
```

## Spring Boot connection
`@Scheduled` clean-up and the S3 SDK for content.

## Real-world example
Developers share logs and snippets this way.

## Trade-offs
Object storage is cheap but adds a second lookup.

## Confusion trap
Deleting only metadata leaves orphaned files.

## Interview tip
Reuse ideas from URL shortener and highlight what differs.

## Quick check
### Why not store large text in the main table?
It bloats the database.
### How is expiry enforced?
Check on read and clean up later.
