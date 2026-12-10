## What and why
Turn a long link into a short one and redirect visitors quickly.

## How it works
These are illustrative design assumptions, not any company's actual internals.

**Requirements:** create short links, redirect, optional expiry; low redirect latency.

**Estimates (assumed):** 10 million new links a month is about 4 a second; at 100 reads per write, about 400 redirects a second.

**API:** `POST /links` and `GET /{code}`.

**Data model:** `links(code primary key, long_url, user_id, expires_at)`.

**Deep dive:** Encode a unique number in base62; 7 characters give about 3.5 trillion codes. Sequential codes are guessable, so scramble ids if that matters. Cache popular codes. Count clicks asynchronously through a queue.

```mermaid
flowchart LR
    U[User] --> A[App] --> C{Redis}
    C -->|hit| U
    C -->|miss| D[(Database)]
```

## Spring Boot connection
`@GetMapping("/{code}")` returning a 302, with `@Cacheable` on the lookup.

## Real-world example
Link shorteners are common in SMS and social posts.

## Trade-offs
302 lets you count every click; 301 is cached by browsers and reduces load.

## Confusion trap
Random codes need a uniqueness check.

## Interview tip
Point out that the system is read-heavy.

## Quick check
### Why base62?
It gives short codes using letters and digits.
### 301 or 302 for click analytics?
302.
