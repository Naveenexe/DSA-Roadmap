## What and why
Images and videos are large. Object storage holds them cheaply and durably, outside your database.

## How it works
Files are stored as **objects** in **buckets**, addressed by key. The database keeps only the key and metadata. A **pre-signed URL** lets a client upload or download directly for a limited time, so the file does not pass through your server. Large files use multipart upload.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant S as Object storage
    C->>A: Ask to upload photo
    A-->>C: Pre-signed URL
    C->>S: Upload file
    C->>A: Confirm upload
    A->>A: Save key in database
```

## Spring Boot connection
The AWS SDK's `S3Presigner` creates pre-signed URLs. Check file type and size.

## Real-world example
Amazon S3 is widely used for user uploads, backups and static sites.

## Trade-offs
Cheap and highly durable, but higher latency than local disk and not meant for frequent small in-place edits.

## Confusion trap
Keeping uploads on one server's disk breaks as soon as you add a second server.

## Interview tip
Say "metadata in the database, bytes in object storage, delivery through a CDN".

## Quick check
### What is stored in the database?
The object key and metadata.
### Why use pre-signed URLs?
Large files bypass the application server safely.
