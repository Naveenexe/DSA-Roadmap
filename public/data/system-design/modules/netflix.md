## What and why
Subscription video streaming from a prepared catalogue.

## How it works
These are illustrative design assumptions, not any company's actual internals.

**Requirements:** browse, play smoothly, resume position.

**Estimates (assumed):** 5 million concurrent viewers x 5 Mbps = about 25 Tbps.

**API:** `GET /home`, `GET /play/{id}`, `PUT /progress/{id}`.

**Data model:** catalogue, subscriptions, `progress(user_id, video_id, seconds)`.

**Deep dive:** Encoding happens before release. The backend handles accounts and chooses files; the CDN carries the video. Cache catalogue pages and precompute recommendations, with a popular list as fallback.

```mermaid
flowchart LR
    U[Viewer] --> API[Backend services]
    API -->|which server and file| U
    U -->|video| C[CDN edge]
    O[(Encoded catalogue)] -->|prefill off-peak| C
```

## Spring Boot connection
Spring Boot services suit the control side, with circuit breakers.

## Real-world example
Netflix uses its Open Connect CDN and popularised Chaos Monkey for failure testing.

## Trade-offs
Prefilling edges saves bandwidth but needs popularity prediction.

## Confusion trap
The application servers do not stream the video.

## Interview tip
Contrast with YouTube: curated catalogue versus constant uploads.

## Quick check
### What carries video bytes?
The CDN.
### What is a good fallback for recommendations?
Popular titles.
