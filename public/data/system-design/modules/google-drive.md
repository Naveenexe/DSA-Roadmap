## What and why
Store files, sync them across devices and share them.

## How it works
These are illustrative design assumptions, not any company's actual internals.

**Requirements:** upload, download, sync, share, versions.

**Estimates (assumed):** 10 million users x 5 GB = 50 PB before copies.

**API:** `POST /files`, `PUT /chunks/{hash}`, `GET /changes?cursor=`.

**Data model:** `files`, `versions`, `chunks(hash, location)`, `permissions`.

**Deep dive:** Split files into chunks and upload only changed ones; hashes detect duplicates. Resume interrupted uploads. If two devices edit the same version, keep a conflict copy. Check permissions on every access.

```mermaid
flowchart LR
    D[Device] --> M[Metadata service] --> DB[(Metadata)]
    D --> S[(Chunk storage)]
    M --> N[Notify other devices]
```

## Spring Boot connection
Store metadata with JPA and chunks in object storage.

## Real-world example
Sync clients upload large files in resumable parts.

## Trade-offs
Chunking saves bandwidth but increases metadata.

## Confusion trap
Sync is not the same as real-time co-editing.

## Interview tip
Separate metadata from file bytes.

## Quick check
### Why chunk files?
To resume and send only changes.
### How are conflicts handled?
Version check and a conflict copy.
