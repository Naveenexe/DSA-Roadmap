## What and why

In our previous case study (Amazon), we managed structured catalog rows and strict inventory transactions. Now switch back to massive unstructured files and design **Google Drive** (cloud file storage & multi-device sync): users upload PDFs, photos, and `200 MB` presentations from laptops and phones, organize folders, share links with view/edit permissions, and see updates synced cleanly across every device.

Notice two brutal inefficiencies if we copy a naive single-blob upload design:
1. If you edit **one typo** on slide 4 of a **`100 MB` PowerPoint**, uploading the entire `100 MB` over 4G wastes 99.9% of bandwidth!
2. If you drop Wi-Fi at `80%`, restarting from `0 MB` frustrates users—and if two offline laptops edit `v4` simultaneously, blindly overwriting erases someone's work silently!

Solving this via **Chunking + Content-Hash Deduplication**, **Metadata vs Chunk Separation**, **Delta Cursor Sync (`GET /changes?cursor=`)**, and **Optimistic Version Conflict Copies** makes cloud sync fast, cheap, and safe. All numbers below are **illustrative design assumptions**, not Google's internal specs.

## Functional and non-functional requirements

### Functional requirements
1. **Upload & download files:** Store large files reliably with pause/resume support.
2. **Delta multi-device sync:** Sync edits quickly across Desktop, Web, and Mobile without downloading untouched files.
3. **Version history:** View or restore previous saved versions (`v1`, `v2`, `v3`).
4. **Sharing & permissions:** Share files/folders (`VIEWER`, `EDITOR`) and check access strictly on every read/write.

### Non-functional requirements
- **Bandwidth & storage savings:** Split files into chunks; **only upload/download modified chunks**, and deduplicate identical chunks across versions/users.
- **High durability (`99.999999999%`):** Saved files must never corrupt or vanish (`S3`-grade chunk storage).
- **Zero silent overwrites:** Concurrent edits to the same version create a safe conflict copy rather than destroying data.
- **Scale separation:** Keep `50+ PB` of raw chunk bytes completely out of the relational Metadata DB.

## Estimation with arithmetic

Let's size our **assumed** cloud drive platform:
- **Total raw storage:** Assume **10 million users** averaging **`5 GB` stored each**.
  - `10,000,000 × 5 GB = 50,000,000 GB =` **`50 PB`** logical data (or **`150 PB`** across 3x redundancy *before* chunk deduplication and compression!).
  - Notice: with cross-version chunk deduplication (editing 1 chunk in a 25-chunk file reuses `24` existing chunks!) + compression, real stored chunk bytes drop dramatically!
- **Metadata footprint (10,000x smaller than blobs!):**
  - Assume `1,000` files/user = `10 billion` file metadata rows × `500 bytes` ≈ **`5 TB`** of sharded SQL metadata (`~500 MB` per million rows—trivial alongside `50 PB`!).
- **Sync QPS:**
  - Assume `10M` users sync `5` edits/day = `50M sync commits/day` (`~580 writes/sec` avg, `5x` peak ≈ **`~3,000 writes/sec`**).

## API design

1. **Check chunks / Initiate upload:** `POST /api/v1/files/init` -> client sends `[sha256_chunk1, sha256_chunk2, ...]` and server replies with **ONLY missing chunk hashes** + Pre-signed S3 PUT URLs!
2. **Upload single chunk:** `PUT {presignedChunkUrl}` (`4 MB` directly to Object Storage!).
3. **Commit new file version (optimistic lock!):** `POST /api/v1/files/{fileId}/commit`

```json
// Request
{ "expectedVersion": 4, "chunkHashes": ["h1a...", "h2b...", "h99z_new..."] }

// Response (200 OK -> version 5, OR 409 Conflict if server is already at version 5!)
{ "fileId": "f_7710", "newVersion": 5, "syncCursor": 994120 }
```

4. **Incremental delta sync:** `GET /api/v1/changes?cursor=994000` -> returns list of files changed since cursor `994000`!

## Data model

Separate metadata hierarchy, immutable version snapshots, content-addressed chunks, and permissions:

```sql
CREATE TABLE files (
    file_id VARCHAR(36) PRIMARY KEY,
    owner_id BIGINT NOT NULL,
    parent_folder_id VARCHAR(36) NULL,
    name VARCHAR(255) NOT NULL,
    current_version INT NOT NULL DEFAULT 1,
    updated_at TIMESTAMP NOT NULL
);

CREATE TABLE file_versions (
    version_id BIGINT PRIMARY KEY,
    file_id VARCHAR(36) NOT NULL,
    version_num INT NOT NULL,
    chunk_hashes_json TEXT NOT NULL,   -- Ordered array of SHA-256 chunk hashes!
    UNIQUE KEY uk_file_ver (file_id, version_num)
);

CREATE TABLE chunks (
    sha256_hash CHAR(64) PRIMARY KEY,  -- Content-addressed! Identical 4MB blocks store ONCE!
    s3_key VARCHAR(255) NOT NULL,
    size_bytes INT NOT NULL
);

CREATE TABLE permissions (
    resource_id VARCHAR(36) NOT NULL,
    user_id BIGINT NOT NULL,
    role VARCHAR(16) NOT NULL,         -- VIEWER, EDITOR, OWNER
    PRIMARY KEY (resource_id, user_id)
);
```

## Simple design

Initially, laptops upload whole files directly to a Spring Boot server which writes metadata to MySQL and full files to Object Storage:

```mermaid
flowchart TD
    D1["Laptop A"] -->|"Upload full 100 MB"| App["Spring Boot Drive App"]
    App --> DB[("Metadata DB")]
    App --> S3[("Object Storage")]
    App -->|"Download full 100 MB"| D2["Laptop B"]
```

## What breaks as traffic grows

At `10M` users and `50 PB`:
1. **Whole-file re-uploads waste 95% bandwidth:** Changing one paragraph in a `50 MB` document re-uploads and re-downloads all `50 MB` across every synced device!
2. **Duplicate version storage explodes PB bills:** Saving `20` versions of a `100 MB` file stores `2 GB` instead of `104 MB` (`100 MB` base + twenty `200 KB` changed chunks)!
3. **Silent overwrites lose work:** Alice edits `report.pdf (v4)` on a flight while Bob edits `v4` at the office; whoever uploads second accidentally erases the first person's edit!
4. **Polling storms:** `10M` desktop sync agents polling `GET /changes` every `5 seconds` generate **`2 million empty requests/sec`**!

## Final architecture

Combine **Client-Side Chunking (`4 MB` blocks + SHA-256)**, **Metadata Service (Sharded SQL + Redis)**, **Direct-to-S3 Chunk Storage**, and **Notification Bus (Kafka + WebSocket/SSE)** pushing lightweight *"wake up and pull `/changes?cursor=`"* signals to online devices:

```mermaid
flowchart TD
    D1["Desktop / Mobile Sync Client (Chunker + Hasher)"] -->|"1. Init & Commit metadata"| Meta["Metadata Service"]
    Meta --> DB[("Sharded Metadata DB (files, versions, chunks, perms)")]
    D1 -->|"2. PUT missing chunks directly"| S3[("S3 Chunk Storage + CDN")]
    Meta -->|"3. Change event"| Bus[("Kafka -> Sync Notifier (WebSockets/SSE)")]
    Bus -->|"4. Wake other devices"| D2["Phone / Other Laptop"]
    D2 -->|"5. GET /changes?cursor= + pull missing chunks"| Meta
```

## Deep dive 1: Chunking, Content-Hash Deduplication, and Delta Sync

Watch what happens when Alice edits page 30 of a `100 MB` PDF already synced at `v4` (`25 chunks` of `4 MB` each):

```mermaid
sequenceDiagram
    participant L1 as Laptop A (Alice)
    participant M as Metadata Service
    participant S3 as S3 Chunk Bucket
    participant Notif as Sync Notifier -> Laptop B
    Note over L1: Split 100MB into 25 x 4MB chunks & compute SHA-256
    L1->>M: POST /files/init (25 hashes: h1..h24 unchanged, h25_new changed)
    M-->>L1: Only h25_new is missing! Return 1 Pre-signed PUT URL
    L1->>S3: PUT 4MB chunk h25_new directly (saved 96 MB!)
    L1->>M: POST /files/f_77/commit (expectedVersion=4, hashes=[h1..h24, h25_new])
    M-->>L1: 200 OK (version 5!)
    M--)Notif: Push "sync available" to Alice's other online devices
    Notif->>L1: (Laptop B calls GET /changes?cursor=... -> downloads ONLY 4MB h25_new!)
```

Look closely at three wins in that single sequence:
1. **Resumable & incremental uploads:** If Wi-Fi drops mid-upload of a `200 MB` video (`50` chunks) after chunk `38` completes, retrying `POST /files/init` tells the laptop *"Upload only chunks `39..50`!"*
2. **Version deduplication for free:** `file_versions` for `v4` (`[h1..h25_old]`) and `v5` (`[h1..h24, h25_new]`) **share `24` immutable S3 chunks**—keeping `v4` 100% restorable while storing only `4 MB` extra!
3. **Zero polling storm:** Online sync clients hold lightweight SSE/WebSocket channels (or exponential backoff heartbeats) waiting for a `"new cursor"` ping before calling `GET /changes?cursor=lastCursor`—pulling **only** newly changed metadata + missing `h25_new`! (Bonus: **Rabin fingerprinting / content-defined chunking** shifts chunk boundaries dynamically when inserting bytes at the start of a file so chunks `2..25` still match!)

## Deep dive 2: Versioning, Optimistic Concurrency, and Conflict Copies

Important reminder from **Confusion Trap**: **File Sync (Google Drive / Dropbox Desktop Sync) is NOT the same as real-time Google Docs co-editing!** Real-time character-by-character editing uses specialized **Operational Transformation (OT) or CRDTs** over live WebSockets, whereas binary file sync (`PDF`, `PSD`, `ZIP`) saves discrete **whole-file versions** safely using **Optimistic Concurrency Control (`expectedVersion`)**!

Trace what happens when two users (or Alice's offline laptop + phone) both edit `v4`:

```mermaid
flowchart TD
    Start["File at v4 on both Laptop A & Laptop B"] --> A["Laptop A commits first: expectedVersion=4 -> v5 OK!"]
    A --> B["Laptop B commits later: expectedVersion=4 (Server has 5!)"]
    B --> Check{"expectedVersion == current_version?"}
    Check -->|"No (4 != 5)"| Reject["409 Conflict! Never overwrite A's v5!"]
    Reject --> Copy["Client uploads B's edit as 'report (Laptop B conflict).pdf' -> BOTH preserved!"]
```

Both people's work stays 100% intact, and the user merges cleanly at their convenience!

## Failure handling

```mermaid
flowchart TD
    Fail["Drive Failure Scenarios"] --> F1["Unauthorized download attempt -> Check permissions table BEFORE signing S3 GET URL"]
    Fail --> F2["File deleted or old version pruned -> Wait until chunk reference count == 0 before S3 delete"]
    Fail --> F3["Metadata DB down -> Queue local client edits cleanly; retry with Idempotency + expectedVersion"]
```

1. **Permission checks on every access:** Remember **Security at Scale**: never return an S3 chunk URL without first verifying `permissions` (`OWNER`, `EDITOR`, `VIEWER`, inheriting folder ACLs) for `currentUserId`!
2. **Safe chunk garbage collection (`ref_count`):** Because `v4` and `v5` (and potentially two identical copies shared across accounts!) point to the **same `sha256_hash` chunk** in `chunks`, **NEVER delete an S3 chunk when deleting 1 file** unless a mark-and-sweep / reference check confirms zero live `file_versions` still point to that hash!
3. **Checksum validation:** Compute `SHA-256` on uploaded chunk bytes in S3/ingest so silent network bit-flips never corrupt stored backups.

## How to present it in a 45-minute interview

- **0–5 min:** Scope upload/download, multi-device sync, versions, sharing permissions, and clarify **file sync vs real-time Docs OT/CRDT co-editing**.
- **5–10 min:** Quick math (`10M users × 5 GB = 50 PB` chunk storage in S3 vs **only `~5 TB` SQL metadata**—10,000x ratio!).
- **10–25 min:** Draw **Metadata Service (Sharded SQL + Redis)** separated cleanly from **Direct S3 Chunk Storage** + **Kafka/WebSocket Sync Notifier (`GET /changes?cursor=`)**.
- **25–38 min:** Deep dive into **`4 MB` Chunking + `SHA-256` Deduplication** (init checks missing hashes -> direct S3 PUT -> commit) and **Optimistic Concurrency `expectedVersion` conflict copies**.
- **38–45 min:** Discuss **chunk ref-counting/mark-sweep before S3 deletion**, **per-request permission checks before pre-signing**, and resumable retries.

## Spring Boot connection

In Spring Boot, **JPA `@Version`** enforces optimistic concurrency on file commits effortlessly while `S3Presigner` issues chunk-level upload/download URLs:

```java
@Entity
@Table(name = "files")
public class DriveFileEntity {

    @Id
    private String fileId;
    private long ownerId;
    private String name;

    @Version
    private int currentVersion; // JPA appends "AND current_version = ?" automatically!
}
```

```java
@Service
public class FileSyncService {

    private final DriveFileRepository fileRepo;
    private final PermissionRepository permRepo;
    private final ChunkRepository chunkRepo;
    private final S3Presigner presigner;

    public FileSyncService(
            DriveFileRepository fileRepo,
            PermissionRepository permRepo,
            ChunkRepository chunkRepo,
            S3Presigner presigner) {
        this.fileRepo = fileRepo;
        this.permRepo = permRepo;
        this.chunkRepo = chunkRepo;
        this.presigner = presigner;
    }

    public List<String> findMissingChunkHashes(long userId, String fileId, List<String> clientHashes) {
        permRepo.assertCanEdit(userId, fileId);
        // Deduplicate: ask client to upload ONLY hashes absent from `chunks` table!
        Set<String> existing = chunkRepo.findExistingHashes(clientHashes);
        return clientHashes.stream().filter(h -> !existing.contains(h)).toList();
    }
}
```

Line by line:
- `@Version` on `currentVersion` makes Hibernate emit `UPDATE files SET current_version = 5 ... WHERE file_id = ? AND current_version = 4`—automatically throwing `OptimisticLockingFailureException` (`HTTP 409 Conflict`) if another device committed `v5` first!
- `permRepo.assertCanEdit(userId, fileId)` prevents unauthorized users from probing hashes or attaching unpermitted files.
- `findMissingChunkHashes` filters out chunks already residing safely in S3, cutting upload bandwidth dramatically.

## Real-world example

Modern desktop sync clients such as **Google Drive** and **Dropbox** split large files into chunks locally, hash chunks to detect duplicates and resume cleanly across Wi-Fi drops, communicate deltas via cursor sync endpoints, and preserve conflicting offline edits as separate conflict copies rather than silently overwriting user data. The Spring Boot JPA `@Version` + SHA-256 S3 chunk-store architecture above is an **illustrative design** built from standard primitives.

## Trade-offs

| Decision | Chosen Approach | Alternative | Trade-off |
| :--- | :--- | :--- | :--- |
| Upload unit | **`4 MB` SHA-256 chunks** | Single whole-file upload | Huge bandwidth savings on edits, easy resume, cross-version dedup; more metadata rows to track |
| Conflict strategy | **Optimistic lock (`expectedVersion`) + Conflict copy** | Last-Write-Wins overwrite | Zero silent data loss; user occasionally merges two conflict files manually |
| Sync trigger | **WebSocket/SSE wakeup + `GET /changes?cursor=`** | Polling every 5 seconds | Avoids millions of empty polls/sec; maintains lightweight notification channels |

## Confusion trap

### Mistake 1: Confusing File Sync (Google Drive) with Real-Time Collaborative Editing (Google Docs)
**Wrong idea:** "Explain Drive sync using character-level OT or CRDT conflict-free merging on every keystroke."
**Correct idea:** Real-time character co-editing inside **Google Docs / Notion** uses OT/CRDTs over live streams. Arbitrary binary **File Sync (Google Drive / Dropbox)** syncs saved chunks and handles concurrent edits via **version checks (`expectedVersion`) + conflict copies**.

### Mistake 2: Deleting an S3 chunk immediately when a user deletes a file
**Wrong idea:** "When Alice clicks Delete on `draft.pdf`, loop through its `chunk_hashes` and call `s3.deleteObject(...)`."
**Correct idea:** **Deduplicated chunks are shared!** Previous versions (`v1`, `v2`), Alice's Trash bin, or another user who saved an identical PDF still point to those exact `sha256` chunks! Always run safe **garbage collection / mark-and-sweep** verifying zero active version references remain before deleting from S3.

### Mistake 3: Mixing `50 PB` of file data inside the same SQL database holding folders
**Wrong idea:** "Store file bytes inside a `BLOB` column in `files` so backups stay in one database."
**Correct idea:** Separating **`~5 TB` SQL metadata** from **`50 PB` S3 chunk storage** keeps folder trees, sharing ACLs, and version lookups blazing fast in RAM while storing petabytes cheaply in Object Storage.

## Interview tip

Open with the **Metadata vs Chunk separation** and walk smoothly through **Delta Sync + Conflict Copies**:
> I separate **Sharded SQL Metadata (`files`, `file_versions`, `chunks`, `permissions`)** from **Content-Addressed S3 Chunk Storage**. Sync clients split files into `4 MB` chunks locally, hash each with `SHA-256`, and upload **only missing chunks** directly via Pre-signed URLs—giving resumable transfers, version deduplication, and 90%+ bandwidth savings on small edits. Online devices receive WebSocket/SSE wakeup hints to fetch deltas via `GET /changes?cursor=`. On concurrent offline edits, **optimistic locking (`expectedVersion`)** rejects stale commits with `409 Conflict` so clients save a **conflict copy** instead of silently destroying someone's work.

Follow-up question to expect:
- *"What happens if someone inserts 500 bytes at the very beginning of a `100 MB` file using fixed `4 MB` boundaries?"* Fixed byte offsets shift every chunk boundary (`0..4MB`, `4..8MB`), invalidating all 25 hashes! Mention **Content-Defined Chunking (Rabin fingerprinting)** which anchors boundaries on byte patterns so only the edited chunk changes!

## Key takeaways

1. Always **separate lightweight SQL Metadata (`~5 TB`) from heavy Object Storage Chunks (`~50 PB`)**.
2. Splitting files into **`4 MB` SHA-256 chunks** gives resumable uploads, delta-only edits, and version deduplication out of the box.
3. Clients check existing hashes first (`POST /files/init`), upload **only missing chunks** directly to S3 via Pre-signed URLs, and commit atomically.
4. Sync clients pull incremental updates cleanly with **cursor pagination (`GET /changes?cursor=`)** triggered by lightweight WebSocket/SSE push signals.
5. Guard against concurrent offline edits using **optimistic locking (`expectedVersion` / JPA `@Version`)**, saving **conflict copies** instead of silently overwriting data.
6. Check `permissions` (`VIEWER`/`EDITOR`) on **every** file metadata and chunk-presign call, and run **reference-checked garbage collection** before deleting shared deduplicated S3 chunks.

## Quick check

### Why split uploaded files into chunks instead of uploading one big blob?
Chunking lets broken uploads resume cleanly from the last missing chunk, sends only modified chunks when a huge file changes slightly, and deduplicates shared chunks across versions.

### How are concurrent offline edits from two devices handled without silent data loss?
The commit endpoint enforces an optimistic version check (`expectedVersion == currentVersion`); the second uploader receives `409 Conflict` and saves a separate conflict copy preserving both users' edits.

### Why shouldn't an S3 chunk be deleted immediately when a single file version is deleted?
Because chunks are content-addressed (`SHA-256`) and shared across multiple file versions or duplicate files; you must wait until garbage collection verifies zero active version references remain.

### How is Google Drive file sync different from Google Docs real-time co-editing?
File sync transfers discrete saved file chunks and resolves races with version locks + conflict copies, whereas Google Docs co-editing merges concurrent keystrokes live using OT or CRDT algorithms.

### How does `GET /changes?cursor=` avoid downloading all 1,000 files on every sync?
The client stores its last synced `cursor` and fetches only metadata entries modified since that cursor, downloading only the newly added chunk hashes.

### Why check `permissions` on every chunk/download request even if the client has the `fileId`?
Because relying on obscured IDs without server-side ownership/ACL checks creates IDOR security holes where unauthorized users could obtain Pre-signed S3 download URLs.

## Next

Next: **Distributed Cache** — wrapping up Stage 5 Case Studies! We have used Redis across URL Shortener, Rate Limiter, Instagram Feed, Uber, and Netflix—now let's step inside and design a **Distributed In-Memory Cache** itself from first principles (consistent hashing, LRU/LFU eviction, stampede defense, and hot-key scaling)!
