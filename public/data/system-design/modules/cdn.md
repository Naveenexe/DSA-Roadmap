## What and why
A Content Delivery Network keeps copies of files on servers near users, which shortens the distance data travels and offloads your server.

## How it works
```mermaid
flowchart LR
    U[User in India] --> E[Nearby edge server]
    E -->|Hit| U
    E -->|Miss| O[Origin server]
    O --> E
```

The first request for a file may go to the origin. Later ones are served from the edge until the copy expires. The `Cache-Control` header sets how long.

## Spring Boot connection
Serve images, CSS and JavaScript through a CDN. Put a content hash in file names (`app.3f9a.js`) so a new version gets a new URL.

## Real-world example
Netflix runs its own CDN, Open Connect, to deliver video from locations close to viewers.

## Trade-offs
Faster delivery and less origin load, but updates can take time to appear and bandwidth has a cost.

## Confusion trap
Do not cache private, per-user responses on a shared CDN unless caching is configured for it. One user could see another's data.

## Interview tip
Mention a CDN whenever the system serves images, video or large static files.

## Quick check
### What is the origin server?
The server holding the original copy.
### How do you force users to get a new file version?
Change its URL, for example with a content hash.
