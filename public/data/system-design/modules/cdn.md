## What and why

Look at our architecture so far after Module 5:

Browser -> Active/Standby Load Balancer -> Stateless Spring Boot Servers -> Redis Cache + MySQL.

Redis stopped `9,000` repeated database queries/sec from hitting MySQL. Yet two problems from Modules 1 and 2 remain unsolved:

1. **Speed-of-light distance:** Suppose your Load Balancer, Spring Boot servers, and Redis live in an AWS data center in Virginia (`us-east-1`). When a user in Mumbai opens your app, even a `1 ms` Redis response still pays **~180 ms** round trip just for packets to travel halfway around the planet through fiber cables.
2. **Heavy static files:** A user profile or homepage does not only request tiny `1 KB` JSON—it downloads a `2 MB` React JavaScript bundle, CSS stylesheets, logos, product photos, and videos. Letting Embedded Tomcat worker threads read and stream `2 MB` files burns CPU, memory, and expensive cloud bandwidth while blocking API calls.

Think of a national coffee chain. Rather than brewing every cup in one central kitchen in Mumbai and flying it to customers in Delhi, Bengaluru, and London, the company keeps **local neighborhood branches** stocked with popular drinks just minutes away from every customer.

A **CDN (Content Delivery Network)** puts a worldwide network of **edge servers** close to your users so static images, CSS, JS, and videos travel 10 ms down the street instead of 200 ms across oceans—and almost never touch your Load Balancer or Spring Boot servers.

## How a CDN works: Edge PoP vs Origin Server

Two terms appear in every CDN design:

- **Origin server:** Your central backend infrastructure (your Load Balancer + Spring Boot servers, or a cloud Object Storage bucket such as Amazon S3) holding the master original files.
- **Edge server / PoP (Point of Presence):** One of hundreds of geographically distributed CDN servers stationed inside cities worldwide (Mumbai, Singapore, Frankfurt, New York).

Here is what happens on the first request vs later requests from India (illustrative latencies):

```mermaid
flowchart TD
    U1["User in Mumbai"] --> E1["Mumbai CDN Edge Server"]
    E1 -->|"Cache Hit (12 ms)"| U1
    E1 -->|"Cache Miss (First Request)"| O["Origin Server (US East - 180 ms)"]
    O -->|"Returns file + Cache-Control"| E1
    U2["User in Frankfurt"] --> E2["Frankfurt CDN Edge Server"]
    E2 -->|"Cache Hit (10 ms)"| U2
```

Let's walk through the exact numbered steps for `/assets/banner.jpg` requested from Mumbai:

1. Browser resolves `cdn.myapp.com` via **DNS** (recall Module 1!). Smart CDN DNS (**GeoDNS / Anycast**) returns the IP address of the **closest edge server**—Mumbai, not Virginia!
2. Browser hits the Mumbai edge server (`~12 ms` away).
3. **Cache Miss (very first Mumbai visitor):** Mumbai edge does not have `/assets/banner.jpg` yet. It asks your **Origin Server** in Virginia (`~180 ms`), gets the file back, saves a local copy on Mumbai edge SSD/RAM, and sends it to the user.
4. **Cache Hit (next 50,000 Mumbai visitors):** Every subsequent user in Mumbai receives `banner.jpg` straight from the Mumbai edge in **`~12 ms`**—and your Load Balancer and Spring Boot servers see **zero traffic**!

Notice the numbers: if `10,000` users open a `500 KB` hero image, serving directly from origin pushes `5 GB` through your servers; with a 99% CDN hit rate, your origin serves `500 KB` **once**!

## Push CDN vs Pull CDN

How do files get onto edge servers in the first place?

```mermaid
sequenceDiagram
    participant D as "Developer / Origin"
    participant E as "CDN Edge"
    participant U as "User"
    Note over D,E: "Pull CDN (Most common)"
    U->>E: "GET /hero.png"
    E->>D: "Miss: fetch from Origin"
    D-->>E: "File + Cache-Control TTL"
    E-->>U: "Delivered & cached for next user"
```

### 1. Pull CDN (Lazy population — default for CloudFront, Cloudflare)
You point `cdn.myapp.com` at your Origin. Whenever an edge server lacks a file on a user's click, the edge **pulls** it from Origin, caches it based on HTTP `Cache-Control` headers, and serves later users automatically.
- **Advantage:** Zero upload sync code needed; unused files never waste edge storage.
- **Disadvantage:** The very first visitor in each region pays one slow origin round trip (`cache miss`).

### 2. Push CDN
Your deploy pipeline proactively uploads files to the CDN whenever you publish new assets or videos.
- **Advantage:** Zero first-user cache miss; great for rare massive releases (like pre-staging a major video premiere or game patch).
- **Disadvantage:** Higher storage cost across global edges even for files nobody downloads; extra deployment complexity.

## Cache-Control headers and cache busting

How does the Mumbai edge know **how long** to hold a copy before checking Origin again? Your Origin attaches the HTTP **`Cache-Control`** response header:

```http
HTTP/1.1 200 OK
Content-Type: application/javascript
Cache-Control: public, max-age=31536000, immutable
```

Wait: if the edge and user browsers hold `app.js` for **1 full year** (`31,536,000 seconds`), what happens when you deploy a critical bug fix tomorrow?! Users would keep running yesterday's stale `app.js` for months!

There are two ways to update cached CDN files cleanly:

1. **Content-hashed filenames (Cache Busting — Best Practice):**
   Modern build tools (like Vite or Webpack) put a hash of file contents right inside the filename:
   - Version 1: `app.3f9a.js` (cached for 1 year!)
   - Version 2: `app.91c4.js` (a brand-new URL!)
   Because `index.html` uses a short TTL (e.g., `Cache-Control: no-cache`), browsers check `index.html`, immediately see the new URL `app.91c4.js`, and fetch the fresh script with zero manual invalidation!

```mermaid
flowchart TD
    B["Browser checks index.html (no-cache)"] --> HTML["Origin returns new script tag: app.91c4.js"]
    HTML --> E["CDN Edge checks app.91c4.js"]
    E -->|"New URL -> Miss once"| O["Origin serves app.91c4.js"]
    O -->|"Cached 1 year (immutable)"| E
```

2. **Manual Cache Purge / Invalidation API:**
   Send a purge request to your CDN (e.g., invalidate `/pricing.png`) when an image at an unchanged URL must update urgently. Purging takes seconds to minutes globally and costs extra API operations at scale, so content hashing is cleaner whenever filenames can change.

## Security and origin shield benefits

Putting a CDN in front of your app also protects your backend:
- **DDoS protection & traffic spikes:** Edge networks sit at huge internet peering points and absorb massive traffic floods or static asset bursts before packets ever reach your Load Balancer.
- **TLS termination at the edge:** TCP and TLS handshakes (Module 1!) finish just `10 ms` away from the user in Mumbai instead of taking `180 ms` across continents to Virginia, making even dynamic API calls feel faster!

## Spring Boot connection

In modern deployments, keep static images, CSS, and React/JS bundles out of Spring Boot when possible (host them on Object Storage + CDN, or sit a CDN in front of your Load Balancer). When Spring Boot **does** return responses that pass through a CDN or browser cache, you **must** control `Cache-Control` headers explicitly!

**Danger rule:** Never let a shared CDN cache private per-user API endpoints!

In `application.properties` or inside a controller returning private vs public responses:

```properties
# Serve Spring Boot static resources with cache control if bundled
spring.web.resources.cache.cachecontrol.max-age=365d
spring.web.resources.cache.cachecontrol.cache-public=true
```

And in your `@RestController`, set explicit cache headers using `ResponseEntity`:

```java
@RestController
@RequestMapping("/api/v1")
public class CatalogController {

    // Public catalog image metadata: safe for shared CDN caching for 5 minutes
    @GetMapping("/public/banners")
    public ResponseEntity<List<BannerDto>> getPublicBanners() {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.maxAge(5, TimeUnit.MINUTES).cachePublic())
                .body(bannerService.findActive());
    }

    // Private user orders: NEVER allow shared CDN caching!
    @GetMapping("/orders")
    public ResponseEntity<List<OrderDto>> getMyOrders() {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(orderService.findForCurrentUser());
    }
}
```

Line-by-line explanation:
- `CacheControl.maxAge(5, TimeUnit.MINUTES).cachePublic()`: Emits `Cache-Control: max-age=300, public`, permitting CDN edge nodes to serve cached banner metadata for 5 minutes without hitting Spring Boot.
- `CacheControl.noStore()`: Emits `Cache-Control: no-store`, instructing **both** CDN edge nodes and intermediate proxies never to store or reuse this personal `/orders` JSON—preventing User B from accidentally receiving User A's private order list! *(Spring Security also sends `Cache-Control: no-cache, no-store, max-age=0, must-revalidate` by default on secured endpoints—do not accidentally override it with `.cachePublic()`!)*

## Real-world example

- **Netflix Open Connect (publicly documented):** Instead of streaming 4K video out of one central US cloud cluster across the world, Netflix operates its own global CDN (**Open Connect**) placing custom appliance servers directly inside local ISP data centers close to viewers. That keeps high-bandwidth video traffic local instead of crossing long-haul internet backbones.
- **Single-Page Web Apps (SPAs):** CloudFront or Vercel Edge caches `index.html` with `max-age=0, must-revalidate` while caching hashed assets (`/assets/index-3f9a.js`) for 1 year (`immutable`). Users always get instant updates with zero stale JavaScript bugs.

## Trade-offs

- **Advantages:** Dramatically cuts latency for distant global users (`~180 ms -> ~15 ms`); slashes origin server CPU and bandwidth bills by offloading 90%+ of static traffic; absorbs DDoS spikes at the edge; improves TLS setup latency.
- **Disadvantages:** Updates can look stale briefly if caching headers are misconfigured; invalidations cost money or wait for TTLs; another vendor/DNS layer to configure and debug when CORS or headers behave oddly.
- **Alternative:** Serving static files directly from your Load Balancer / Nginx or Spring Boot `classpath:/static/` works for small single-region apps with low media volume, avoiding extra CDN setup until global users or image bandwidth demand it.
- **When to choose:** Use a CDN immediately for **any** app serving images, video, downloadable files, or public frontend JS/CSS bundles to users across multiple cities or countries.

## Confusion trap

### Mistake 1: "Let's put every API endpoint behind the CDN with `public` caching to make the whole app faster!"
- **Wrong idea:** Caching `/api/v1/profile` or `/api/v1/orders` with `Cache-Control: public, max-age=60` speeds up user dashboards.
- **Correct idea:** **Critical security bug!** A shared CDN keys responses by URL (unless carefully configured to vary by auth/cookie—which defeats caching anyway). Caching `/api/v1/orders` publicly means User B opening `/api/v1/orders` gets **User A's cached private orders and bank details**! Only cache genuinely public, identical responses (or vary safely with signed URLs/private cookies) on a CDN.

### Mistake 2: "A CDN is basically the same thing as Redis."
- **Wrong idea:** Since both are caches, Redis and a CDN replace each other.
- **Correct idea:** **Redis** lives *inside* your backend data center right beside Spring Boot and MySQL to cache fast-changing **database query results, DTOs, and sessions**. A **CDN** lives *globally near users' cities* to cache **static files, images, video, and public edge responses** before traffic even reaches your Load Balancer. Large systems use **both**.

### Mistake 3: "I uploaded a new `logo.png` to S3, why do users still see the old logo?"
- **Wrong idea:** The CDN is broken.
- **Correct idea:** The edge server is faithfully obeying the `Cache-Control: max-age` TTL you sent earlier! Use **versioned/hashed filenames** (`logo.v2.png`) or trigger a **CDN invalidation purge**.

## Interview tip

**Interviewer question:** *"Our web app hosts high-resolution product photos and serves users in India, Europe, and the US from a US backend. Pages feel sluggish abroad and image bandwidth costs are huge. How do you solve it?"*

**Strong answer:**
*"Store the product images in **Object Storage** (like S3) and place a **Pull CDN** (such as CloudFront or Cloudflare) in front of both static assets and frontend bundles."*

Follow up with three sharp engineering points:
1. **Caching policy:** Use long `Cache-Control: public, max-age=31536000, immutable` paired with **content-hashed URLs** (`photo-8f3b.webp`) so updates appear instantly without purging.
2. **Privacy boundary:** Keep authenticated JSON endpoints on `Cache-Control: no-store` (or uncached pass-through) so user data never leaks across shared edges.
3. **Combined stack:** Explain how **CDN** stops static bytes at the user's city, **Load Balancers** scale Spring Boot, and **Redis** protects MySQL from repeated dynamic queries.

## Key takeaways

1. A **CDN (Content Delivery Network)** caches copies of files on **edge servers (PoPs)** geographically close to users.
2. Edge caching beats speed-of-light network latency (`~180 ms` across oceans -> `~10–20 ms` locally) and offloads heavy image/CSS/JS bandwidth from your Origin.
3. The **Origin server** holds the authoritative master copy; the edge serves **Cache Hits** directly and only contacts Origin on a **Cache Miss**.
4. **Pull CDNs** fetch and cache files automatically on first request; **Push CDNs** require pre-uploading content upfront.
5. `Cache-Control` headers tell edges and browsers how long to store a file (`max-age`) and whether sharing across users is allowed (`public` vs `no-store`).
6. Always **cache-bust** static files using content hashes (`app.3f9a.js`) so new deployments bypass old long-lived edge caches cleanly.
7. **Never** cache private user API responses (`/orders`, `/profile`) with `public` CDN headers—that leaks one user's data to another.
8. CDNs complement **Redis**: CDNs cache static/public files near users globally; Redis caches dynamic query data next to Spring Boot and MySQL.

## Quick check

### What is the difference between a CDN Edge Server and the Origin Server?
The **Origin Server** (your backend or S3 bucket) stores the original master copy of your files. **Edge Servers (PoPs)** are CDN servers distributed across cities worldwide that cache local copies closer to users so repeat requests never hit your origin.

### How do Pull CDNs and Push CDNs populate files differently?
In a **Pull CDN**, you configure your origin URL and the edge pulls and caches each file lazily the first time a nearby user requests it. In a **Push CDN**, you actively upload files directly to the CDN ahead of user traffic.

### You set `Cache-Control: public, max-age=31536000` on `app.js` and deploy a bug fix today. How do you ensure users get the new file immediately?
Include a **content hash in the filename** (e.g., `app.3f9a.js` -> `app.91c4.js`) referenced by a short-TTL or `no-cache` `index.html`, or explicitly purge the old path on the CDN. Changing the filename gives users a brand-new URL that triggers an instant fresh fetch.

### Why is putting `Cache-Control: public, max-age=60` on `/api/v1/orders` dangerous?
Because a shared CDN edge caches responses by URL and serves that cached copy to anyone else hitting the same endpoint—meaning User B could receive User A's private order history. Private user endpoints must send `Cache-Control: no-store`.

### How do Redis and a CDN differ if both are "caches"?
**Redis** sits inside your backend data center to cache dynamic database query results, DTOs, and sessions across Spring Boot instances. A **CDN** sits at global network edges near users to cache static files (images, CSS, JS, video) and offload bandwidth and ocean round trips.

### Why does a CDN still improve performance even when a Spring Boot server is super fast?
Because physical fiber distance creates unavoidable latency (often `100–250 ms` per round trip across continents). Moving files and TLS handshakes to an edge server in the user's own city cuts that physical travel distance dramatically.

## Next

**Module 7: SQL vs NoSQL** — With CDNs serving static assets, Load Balancers scaling Spring Boot, and Redis shielding reads, let's examine our data storage layer itself: when does MySQL shine, and when should a feature use Key-Value, Document, Wide-Column, or Graph NoSQL databases?
