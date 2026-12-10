## What and why
Upload, process and stream video.

## How it works
These are illustrative design assumptions, not any company's actual internals.

**Requirements:** upload, playback at several qualities, view counts.

**Estimates (assumed):** 500 hours of uploads a day at 2 GB an hour = about 1 TB of originals a day.

**API:** `POST /videos` returns an upload URL; `GET /videos/{id}`.

**Data model:** metadata `(id, owner, title, status)`; files in object storage.

**Deep dive:** Transcode into several resolutions split into short segments. The player uses **adaptive bitrate** streaming (HLS or DASH) to match the connection. Count views asynchronously and aggregate.

```mermaid
flowchart LR
    U[Uploader] --> S[(Raw storage)] --> Q[(Queue)] --> T[Transcoders] --> O[(Processed files)] --> C[CDN] --> V[Viewer]
```

## Spring Boot connection
Your API issues pre-signed URLs; separate workers run FFmpeg.

## Real-world example
YouTube created Vitess to scale MySQL.

## Trade-offs
More formats improve playback but cost storage and compute.

## Confusion trap
Serving video from the application server does not scale.

## Interview tip
Split into upload path and watch path.

## Quick check
### Why segment video?
So quality can change during playback.
### What serves most video traffic?
The CDN.
