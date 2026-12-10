## What and why

In our previous lesson on Unique ID Generation, we ensured millions of compact database rows (`orders`, `users`, `messages`) get fast, conflict-free keys across shards. Now imagine users on your platform upload **profile photos (`5 MB`)**, **PDF invoices (`2 MB`)**, and **product videos (`500 MB`)**.

Watch what happens with the two naive places beginners put uploaded files:

1. **Store them on the Spring Boot server's local disk (`/var/app/uploads/photo.jpg`):** This works on Day 1 with 1 server. The moment you place a Load Balancer in front of **Server 1** and **Server 2**, Rahul uploads a photo to Server 1, refreshes the page, lands on Server 2, and gets **404 Not Found** because Server 2's disk has nothing! Plus, if Server 1's disk dies, every photo vanishes forever.
2. **Store them as `BLOB` columns inside MySQL:** Storing `500 MB` videos in MySQL balloons database size (`50 GB` metadata becomes `5 TB`), pushes hot indexes out of InnoDB's buffer-pool RAM, slows down backups from 5 minutes to 8 hours, and costs 10x–20x more per gigabyte than specialized file storage.

What breaks if we do not move large binary files elsewhere? Horizontal scaling breaks, database performance tanks, and backups stall.

**Object Storage** (such as **Amazon S3**, Google Cloud Storage, or self-hosted **MinIO**) fixes this by storing raw bytes durably in cheap, shared network storage while your MySQL database stores only the small **object key** and metadata. What new problem does this create? Object storage has higher per-request latency than local SSD (`20–80 ms`), cannot edit 10 bytes inside the middle of a file in place, and still wastes Spring Boot server bandwidth unless clients upload directly via **pre-signed URLs**.

## How Object Storage works: buckets, keys, and flat namespaces

Think of a giant train-station luggage warehouse. Instead of stuffing bulky suitcases into the ticket desk's tiny drawer (your MySQL row), the clerk puts the suitcase in the warehouse under tag `#BAG-9941` and writes only `"#BAG-9941, Rahul, 5kg"` in the ledger.

Object storage organizes data into three simple pieces:
- **Bucket:** A top-level container with a globally or account-unique name (for example, `myshop-media-prod`), similar to a root drive or storage namespace.
- **Object Key:** The unique string identifier inside the bucket, such as `avatars/2026/user-42-8f1c.jpg`. Look carefully: even though it has `/` slashes, object storage is a **flat key-value store**, not a real hierarchical folder filesystem—slashes are just characters in the key name!
- **Object (Bytes + Metadata):** The immutable binary payload (`5 MB` JPEG bytes) plus small HTTP metadata headers (`Content-Type: image/jpeg`, `Cache-Control`, ETag checksum, custom metadata).

Behind the scenes, systems like Amazon S3 automatically replicate every saved object across multiple drives and multiple availability zones inside a region—delivering **99.999999999% (eleven nines) durability** without you managing RAID arrays or disk replacements.

## Why you should never proxy uploads through Spring Boot (Pre-signed URLs)

Here is a massive performance trap! Even after picking Object Storage, beginners often let the browser upload a `20 MB` file to their Spring Boot `@PostMapping("/upload")` endpoint, which reads the stream and re-uploads it to S3.

Look at the math with small numbers: assume **500 users** click Upload on `10 MB` photos during the same few seconds while on slow 4G mobile links taking `10 seconds` each:
- Proxying through Spring Boot ties up `500` Tomcat connections and consumes `2x` network bandwidth (`5 GB` incoming + `5 GB` outgoing through your API pods = `10 GB` wasted), starving tiny JSON requests like `/login` and `/checkout`!

Instead, use **Pre-signed URLs** so the browser talks **straight to Object Storage** without touching Spring Boot's bytes pipeline:

```mermaid
sequenceDiagram
    participant C as Client Browser
    participant API as Spring Boot API
    participant DB as MySQL Metadata DB
    participant S3 as Object Storage (S3)
    C->>API: 1. Request upload (filename, size=5MB, type=image/jpeg)
    Note over API: Verify auth, size <= 10MB, allowed MIME type
    API-->>C: 2. Return Pre-signed PUT URL (expires in 5 min) + objectKey
    C->>S3: 3. HTTP PUT 5MB bytes directly to S3
    S3-->>C: 4. 200 OK (ETag)
    C->>API: 5. POST /photos/confirm (objectKey)
    API->>DB: 6. Save objectKey & userId in MySQL
```

Step by step:
1. Client asks Spring Boot: *"May I upload a 5 MB `image/jpeg`?"* (just a tiny 100-byte JSON call).
2. Spring Boot verifies authentication, file size limit, and allowed file extension, generates a cryptographic **Pre-signed URL** signed with S3 credentials (valid only for that exact `objectKey`, `Content-Type`, and a `5-minute` timer), and returns the URL + `objectKey`.
3. Client uploads the `5 MB` bytes **directly to S3**. Spring Boot handles zero media bytes!
4. Either Client notifies `/photos/confirm` (or S3 emits an upload notification event into Kafka/Lambda) so Spring Boot verifies the object exists and saves the `objectKey` row in MySQL.

```mermaid
flowchart TD
    B["Client Browser"] -->|"Metadata / Confirm (1 KB JSON)"| App["Spring Boot Cluster"]
    App -->|"Save objectKey + metadata"| DB[("MySQL DB")]
    B -->|"Direct Upload (5 MB via Pre-signed PUT)"| S3[("Object Storage Bucket")]
    S3 -->|"Cached Delivery"| CDN["CDN Edge Servers"]
    CDN -->|"Fast 15 ms download"| Viewers["Global Viewers"]
```

Notice the complete read + write picture: **metadata stays in MySQL, bytes live in Object Storage, uploads bypass your API via Pre-signed URLs, and downloads fly fast through a CDN!**

## Multipart uploads and private file downloads

What happens when a user uploads a **500 MB** video over shaky train Wi-Fi? If one single HTTP PUT fails at `490 MB`, the client has to restart from `0 MB` all over again!

Object storage solves this with **Multipart Upload**:
1. **Initiate:** API/client splits the `500 MB` file into **50 chunks of 10 MB each**.
2. **Parallel parts:** The browser uploads Parts `1` through `50` in parallel (using pre-signed URLs per part). If Part `19` drops on flaky Wi-Fi, the browser retries **only Part 19** (`10 MB`), never the whole `500 MB`.
3. **Complete:** Once all 50 ETags return, `CompleteMultipartUpload` tells S3 to stitch Parts `1..50` into one final object atomically.

```mermaid
flowchart TD
    File["500 MB Video File"] --> P1["Part 1 (10 MB) -> OK"]
    File --> P2["Part 2 (10 MB) -> Fails & Retries -> OK"]
    File --> P50["Part 50 (10 MB) -> OK"]
    P1 --> Done["CompleteMultipartUpload (1 S3 Object)"]
    P2 --> Done
    P50 --> Done
```

And for **private files** (such as tax PDFs or medical reports that must NOT sit publicly on a CDN URL): keep the bucket 100% private (`Block Public Access`), and generate a short-lived **GET pre-signed URL** (valid for `60 seconds`) after verifying user ownership in Spring Boot!

## Spring Boot connection

In Spring Boot, use the official **AWS SDK v2** (`software.amazon.awssdk:s3`), which works seamlessly with Amazon S3 as well as S3-compatible stores like MinIO, Cloudflare R2, or DigitalOcean Spaces.

```xml
<dependency>
    <groupId>software.amazon.awssdk</groupId>
    <artifactId>s3</artifactId>
</dependency>
```

Generating a tightly constrained 5-minute upload URL with `S3Presigner`:

```java
@Service
public class MediaPresignService {

    private final S3Presigner presigner;
    private final String bucket = "myshop-media-prod";

    public MediaPresignService(S3Presigner presigner) {
        this.presigner = presigner;
    }

    public PresignedUploadDto createAvatarUploadUrl(long userId, String contentType, long bytes) {
        if (!List.of("image/jpeg", "image/png", "image/webp").contains(contentType)) {
            throw new IllegalArgumentException("Unsupported file type");
        }
        if (bytes <= 0 || bytes > 5 * 1024 * 1024) {
            throw new IllegalArgumentException("Max avatar size is 5 MB");
        }

        String objectKey = "avatars/" + userId + "/" + UUID.randomUUID() + ".img";
        PutObjectRequest putReq = PutObjectRequest.builder()
            .bucket(bucket)
            .key(objectKey)
            .contentType(contentType)
            .contentLength(bytes)
            .build();

        PutObjectPresignRequest presignReq = PutObjectPresignRequest.builder()
            .signatureDuration(Duration.ofMinutes(5))
            .putObjectRequest(putReq)
            .build();

        PresignedPutObjectRequest signed = presigner.presignPutObject(presignReq);
        return new PresignedUploadDto(objectKey, signed.url().toString());
    }
}
```

Line by line:
- First validate `contentType` and `bytes <= 5 MB` before signing anything so attackers cannot ask your server to sign 100 GB executable uploads!
- Build a unique `objectKey` with a UUID so two uploads never accidentally overwrite each other while uploading concurrently.
- Locking `.contentType(contentType)` and `.contentLength(bytes)` inside the signed `PutObjectRequest` forces S3 itself to reject any client tampering with the file type or uploading larger bytes than promised.
- `signatureDuration(Duration.ofMinutes(5))` expires the upload link automatically after 5 minutes. (Remember to verify exact AWS SDK v2 BOM version in your project's `pom.xml`.)

## Real-world example

**Amazon S3** is the industry standard behind user uploads, static web assets, database snapshots, and big-data lakes at massive scale. Publicly documented architectures for media-heavy platforms store thumbnails, video segments, and user uploads in object storage buckets fronted by edge CDNs while keeping only lightweight keys, permissions, and tags inside relational or NoSQL stores.

As an **illustrative design** for a learning platform where instructors upload `300 MB` lecture videos and `2 MB` PDF slides: the backend stores course metadata and `s3_key` strings in MySQL, issues `Multipart` pre-signed URLs for video uploads directly from the browser, serves public preview thumbnails via CloudFront/Cloudflare CDN, and signs `60-second` GET pre-signed URLs for paid private PDFs.

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Practically unlimited cheap storage; 11-nines durability across zones; zero disk sync bugs across stateless app pods; integrates cleanly with CDNs |
| Disadvantages | Higher latency (`20–80 ms`) than local SSD; objects are immutable (cannot modify 10 bytes mid-file without overwriting); orphan files accumulate if uploads abandon before DB confirmation |
| Alternatives | Local server disk (only fine for temporary scratch files); Shared network filesystem / EFS / NFS (good when legacy apps need POSIX folders, pricier and harder to scale globally than S3); MySQL BLOBs (only tiny < 10 KB icons if transactional atomicity is strict) |
| When to choose | Almost always use Object Storage for user images, videos, audio, PDFs, backups, exports, and logs |

## Confusion trap

### Mistake 1: Saving uploaded files on the Spring Boot server's local filesystem
**Wrong idea:** "Writing uploads to `/opt/app/uploads/` is faster and free."
**Correct idea:** The moment you add a second Spring Boot server behind a load balancer or redeploy a Docker container, local files vanish or live on only one node, breaking downloads with 404 errors.

### Mistake 2: Signing unrestricted pre-signed URLs or skipping server-side validation
**Wrong idea:** "Once S3 handles uploads via pre-signed URLs, my server needs zero security checks."
**Correct idea:** Without pinning `contentType`, `contentLength`, short expiry (`5 min`), and authenticated user prefix, malicious users can abuse signed URLs to host arbitrary huge files inside your bucket and spike your S3 bill. Also remember S3 objects are *not* automatically scanned—consider background virus/content checks on upload events.

### Mistake 3: Calling object storage keys "folders" and trying `UPDATE` in place
**Wrong idea:** "Renaming a folder in S3 is instant, and I can append lines onto an S3 log file like local Linux files."
**Correct idea:** Object storage is flat (`a/b/c.txt` is just a key string): "renaming a folder" means copying and deleting every single key under that prefix, and objects cannot be edited in place—you upload a new version or use lifecycle rules to prune orphaned files.

## Interview tip

If asked: **"Where do you store user photos and videos, and how does uploading work at scale?"**

Deliver the golden summary right away:
> **"Metadata in the database, bytes in object storage, delivery through a CDN."** Never store heavy media in MySQL BLOBs or on local app-server disks because local disks break horizontal scaling. For uploads, the client requests a short-lived **pre-signed URL** (and uses **multipart upload** for large videos) from Spring Boot after auth, size, and MIME validation, then uploads directly to S3 so app servers never proxy gigabytes of streams. Upon completion, Spring Boot stores the `object_key` in MySQL, serves public media through a CDN, and uses short-lived GET pre-signed URLs for private files.

Follow-up question to expect:
- *"What happens if a user uploads to S3 via a pre-signed URL and closes their browser before calling `/confirm`?"* Explain **orphan cleanup**: tag or track pending keys in DB and run an S3 Lifecycle Policy (or cleanup job) deleting unconfirmed uploads after 24 hours.

## Key takeaways

1. Keep large files (`images`, `videos`, `PDFs`) out of both local server disks (breaks multi-server scaling) and MySQL BLOBs (bloats RAM and backups).
2. Object Storage stores immutable **objects** (`bytes + metadata`) by string **key** inside **buckets** across flat namespaces with multi-zone durability.
3. Follow the three-part rule: **metadata in DB, bytes in Object Storage, reads via CDN**.
4. Use **Pre-signed URLs** (`S3Presigner`) so clients upload and download large payloads straight to S3 without choking Spring Boot threads or doubling network bandwidth.
5. Always pin `contentType`, `contentLength`, and a short expiry (`1–5 minutes`) inside upload pre-signed URLs.
6. Use **Multipart Upload** (`5–10 MB` chunks) for big files so shaky networks retry one failed chunk instead of restarting hundreds of megabytes.
7. For confidential documents, block public bucket access and issue short-lived `60-second` GET pre-signed URLs after checking user permissions.
8. Add lifecycle expiration rules to sweep orphaned uploads that never completed confirmation.

## Quick check

### What gets stored in the database vs Object Storage?
The database stores the lightweight `object_key` and metadata (owner ID, file size, MIME type, upload timestamp), while Object Storage stores the raw binary file bytes.

### Why use pre-signed URLs instead of uploading files through Spring Boot?
Because pre-signed URLs let clients upload and download straight to Object Storage safely for a few minutes, saving Spring Boot Tomcat threads and cutting API server network bandwidth in half.

### Why does saving uploads on a server's local disk break horizontal scaling?
When a load balancer adds a second app server (or containers restart), files saved on Server 1's disk are unreachable from Server 2 and lost if Server 1 dies.

### How does Multipart Upload help with a 500 MB video upload?
It splits the video into small chunks (such as `10 MB` parts) uploaded in parallel so if Wi-Fi drops, the client retries only the failed chunk instead of restarting all `500 MB` from zero.

### Can you edit 10 bytes inside the middle of an S3 object in place?
No. Objects in object storage are immutable; modifying an object requires uploading a new replacement object (or version) under that key.

### How do you clean up files if a user finishes uploading to S3 but closes the tab before confirming?
Either store a `PENDING` upload record and run a scheduled cleanup job, or upload unconfirmed files to a `temp/` prefix with an S3 Lifecycle rule that auto-deletes unmoved objects after 24 hours.

## Next

Next: **WebSockets, SSE and Polling** — up to now, every action from REST APIs to pre-signed URLs starts with the browser asking the server. What happens when the *server* needs to push live chat messages, notifications, or live order tracking updates straight to users in real time?
