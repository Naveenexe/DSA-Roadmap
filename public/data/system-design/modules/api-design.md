## What and why

In Modules 1 and 2, we traced how a request travels (`Browser -> DNS -> Spring Boot -> MySQL`) and saw how **latency** and **bottlenecks** limit our single-server app. We also noticed that huge payloads and unindexed queries quickly choke both the network and MySQL.

Now look at the doorway into your backend: **your API**.

An **API (Application Programming Interface)** is the contract between your server and its clients (web frontend, Android/iOS mobile apps, or partner services). Think of it like a printed restaurant menu plus an order slip. Once thousands of customers have a copy of your menu, renaming "Item #4" or changing prices without warning causes confusion everywhere.

What breaks when API design is sloppy?
1. Returning all 500,000 orders in `GET /orders` sends a 50 MB JSON payload that crashes mobile clients and stalls MySQL (hitting both the network and DB bottlenecks from Module 2!).
2. Returning `200 OK` with an error message inside JSON tricks frontend code into thinking a failed payment succeeded.
3. Retrying a dropped `POST /payments` over shaky mobile 4G charges the customer's credit card **twice**.
4. Returning raw JPA `@Entity` objects exposes internal database fields and breaks mobile apps whenever you refactor a table column.

Before adding load balancers or caches, your API contract must be predictable, paginated, and safe to retry.

## REST resources, HTTP methods, and status codes

In REST APIs, URLs represent **nouns (resources)**—not actions—and HTTP methods tell the server what action to take:

- `GET /users/42/orders` — Read orders belonging to user `42` (never `/getUserOrders?id=42`).
- `POST /orders` — Create a new order.
- `PUT /orders/99` — Replace the entire order `99`.
- `PATCH /orders/99` — Update specific fields (e.g., status only).
- `DELETE /orders/99` — Delete order `99`.

Just as important are **HTTP status codes**—clients and load balancers inspect these numbers before even reading your JSON body:

```mermaid
flowchart TD
    REQ["HTTP Request Arrives"] --> AUTH{"Authenticated?"}
    AUTH -->|"No / Invalid token"| S401["401 Unauthorized"]
    AUTH -->|"Yes"| PERM{"Allowed to access?"}
    PERM -->|"No"| S403["403 Forbidden"]
    PERM -->|"Yes"| VAL{"Valid input & state?"}
    VAL -->|"Bad fields"| S400["400 Bad Request"]
    VAL -->|"Not found"| S404["404 Not Found"]
    VAL -->|"Duplicate / state conflict"| S409["409 Conflict"]
    VAL -->|"Too many calls"| S429["429 Too Many Requests"]
    VAL -->|"Success"| S200["200 OK / 201 Created"]
```

Notice how clear the contract becomes: `2xx` means success (`200 OK`, `201 Created`), `4xx` means the client sent a bad/unauthorized/rate-limited request (`400`, `401`, `403`, `404`, `409`, `429`), and `5xx` (`500`, `503`) means our server or database failed.

## Pagination: offset vs cursor

Never return an unbounded list like `SELECT * FROM orders` in an endpoint. Always **paginate** lists so every request returns a small fixed page (such as 20 items).

There are two ways to paginate in MySQL:

### 1. Offset pagination (`page` and `size`)
This is what beginners build first (`GET /orders?page=2&size=20`), which Hibernate generates as:

```sql
SELECT * FROM orders ORDER BY id DESC LIMIT 20 OFFSET 40;
```

**Why it fails at scale:** Suppose a user or scraper jumps to page `25,000` (`OFFSET 500000`). MySQL does **not** magically teleport to row `500,000`! It must walk past and discard the first `500,000` rows, keep the next `20`, and throw away the rest. That turns a 2 ms query into a multi-second bottleneck, and if new orders arrive while scrolling, items shift and appear duplicated across pages!

- **Advantage:** Simple to understand; allows jumping directly to "Page 7".
- **Disadvantage:** Slow on deep pages (`O(OFFSET + LIMIT)`), and rows drift if inserts happen mid-scroll.

### 2. Cursor (keyset) pagination
Instead of asking *"skip 500,000 rows"*, the client passes the last item ID it saw: `GET /orders?afterId=450000&limit=20`. MySQL executes:

```sql
SELECT * FROM orders WHERE id < 450000 ORDER BY id DESC LIMIT 20;
```

Because `id` has a B-tree primary index, MySQL jumps straight to `450000` in `O(log N)` time and reads only 20 rows—whether you are at item 20 or item 50,000,000!

- **Advantage:** Consistently fast (`< 5 ms`) even millions of rows deep; no duplicate rows when new items arrive.
- **Disadvantage:** Clients cannot jump straight to "Page 42"—best suited for infinite scroll, mobile feeds, and "Next Page" cursors.

```mermaid
flowchart TD
    Q["Need Page at 500,000 rows deep"] --> CH{"Pagination Type?"}
    CH -->|"Offset (OFFSET 500000)"| OFF["Scans & discards 500,000 rows -> Slow"]
    CH -->|"Cursor (WHERE id < lastId)"| CUR["Index seek straight to lastId -> Reads 20 rows"]
```

## Idempotency and preventing duplicate writes

Imagine a user taps **"Pay ₹500"** while riding a train with unstable mobile signal:

1. Phone sends `POST /payments` (`₹500`).
2. Your Spring Boot server charges the card, inserts the payment into MySQL, and sends back `201 Created`.
3. The train enters a tunnel—the **response packet drops** before reaching the phone!
4. The app sees a network timeout and assumes the request failed, so the user (or app retry logic) sends the exact same `POST /payments` again.

If `POST /payments` blindly runs `INSERT` again, the customer gets **charged ₹1,000 instead of ₹500**!

An operation is **idempotent** if sending the exact same request 1 time or 5 times leaves the system in the **same state** as sending it once:
- `GET`, `PUT`, and `DELETE` are naturally idempotent by design (`DELETE /orders/99` twice still leaves order 99 deleted).
- `POST` is **not** idempotent by default because calling `POST /payments` twice creates two rows.

### The better solution: Idempotency keys
When creating payments or orders, the client generates a unique UUID (`Idempotency-Key: req-abc-123`) once per user checkout attempt and sends it in the header.

```mermaid
sequenceDiagram
    participant C as "Mobile App"
    participant A as "Spring Boot API"
    participant D as "MySQL (Unique Key)"
    C->>A: "POST /payments (Key: abc-123)"
    A->>D: "Save payment + key abc-123"
    D-->>A: "Saved (paymentId=91)"
    A--xC: "Response lost in tunnel"
    C->>A: "Retry POST /payments (Key: abc-123)"
    A->>D: "Lookup key abc-123"
    D-->>A: "Already exists (paymentId=91)"
    A-->>C: "Return saved 201 result (charged once)"
```

Walk through the steps:
1. First request arrives with `Idempotency-Key: abc-123`. Server checks the `idempotency_keys` table (or unique index on `payments.idempotency_key`), charges the card once, stores the key + saved response body inside the same database transaction, and replies `201`.
2. Response drops on the network. Client retries with the **exact same** key `abc-123`.
3. Server looks up `abc-123`, finds it already succeeded, **skips charging the card**, and returns the original saved response (`200` or `201`)!
What breaks if two retries arrive at the exact same millisecond? A database `UNIQUE` constraint on `idempotency_key` blocks the race condition so only one insert can ever win.

## DTOs, validation, versioning, and error format

Three habits keep Spring Boot APIs clean over years of growth:
- **Always use DTOs, never expose JPA entities:** Returning `@Entity User` leaks `passwordHash`, can trigger hidden Hibernate lazy-loading N+1 queries during Jackson serialization (causing Module 2's bottleneck!), and locks your database columns to your API JSON.
- **Version your API (`/api/v1/orders`):** When a breaking change is unavoidable (like renaming `amount` to `totalCents`), launch `/api/v2/orders` while older mobile app versions still call `/api/v1/orders`.
- **Return one consistent error JSON format** via `@RestControllerAdvice` so frontend clients only need one error parser.

## Spring Boot connection

Here is how Spring Boot 3 wires clean status codes, input validation (`@Valid`), DTOs, pagination, idempotency headers, and unified error responses:

```java
@RestController
@RequestMapping("/api/v1/payments")
public class PaymentController {

    private final PaymentService paymentService;

    public PaymentController(PaymentService paymentService) {
        this.paymentService = paymentService;
    }

    @PostMapping
    public ResponseEntity<PaymentDto> createPayment(
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody CreatePaymentRequest request) {

        PaymentResult result = paymentService.processOrFetch(idempotencyKey, request);
        HttpStatus status = result.isNewlyCreated() ? HttpStatus.CREATED : HttpStatus.OK;
        return ResponseEntity.status(status).body(result.dto());
    }

    @GetMapping
    public ResponseEntity<CursorPage<PaymentDto>> listPayments(
            @RequestParam(required = false) Long afterId,
            @RequestParam(defaultValue = "20") int limit) {
        int safeLimit = Math.min(Math.max(limit, 1), 100);
        return ResponseEntity.ok(paymentService.listAfter(afterId, safeLimit));
    }
}
```

Line-by-line explanation:
- `@RequestMapping("/api/v1/payments")`: Sets the resource noun and explicit API version `v1`.
- `@RequestHeader("Idempotency-Key")`: Requires clients to send a unique key per payment intent so retries return the original `PaymentDto` instead of double-charging.
- `@Valid @RequestBody CreatePaymentRequest`: Runs Bean Validation annotations (`@NotNull`, `@Positive`) before your service executes and triggers `400 Bad Request` automatically if invalid.
- `ResponseEntity.status(status).body(...)`: Returns exact HTTP status codes (`201 Created` on first write, `200 OK` on idempotent replay) with a clean `PaymentDto`.
- `int safeLimit = Math.min(Math.max(limit, 1), 100)`: Clamps page size so a malicious or buggy caller cannot pass `?limit=1000000` and crash MySQL.

Pair this with a global `@RestControllerAdvice` (and note Spring Boot 3 also supports RFC 7807 `ProblemDetail` natively):

```java
@RestControllerAdvice
public class GlobalExceptionHandler {
    @ExceptionHandler(ResourceNotFoundException.class)
    public ResponseEntity<ApiError> handleNotFound(ResourceNotFoundException ex) {
        return ResponseEntity.status(HttpStatus.NOT_FOUND)
                .body(new ApiError("NOT_FOUND", ex.getMessage()));
    }
}
```

## Real-world example

Payment platforms like **Stripe** publicly document idempotency keys (`Idempotency-Key` header) on their `POST` endpoints. If a mobile checkout app times out waiting for Stripe's response and retries with the same key within the retention window, Stripe returns the cached status and payload from the original charge rather than executing a second charge.

Likewise, large social feeds (like GitHub's REST API and Slack's API) publicly document **cursor-based pagination** (`cursor` / `Link` headers) instead of deep offset page numbers so scrolling old timeline items stays fast without skipping or duplicating posts.

## Trade-offs

- **REST (JSON over HTTP):**
  - *Advantages:* Human-readable, easy to debug with curl/Postman, HTTP caching works cleanly on `GET`, universal browser/mobile support.
  - *Disadvantages:* Fixed payload shape can cause over-fetching (client receives 20 fields when it needs 2) or extra round trips.
  - *Alternatives:* **GraphQL** (client requests exact nested fields—great for complex UI screens, but harder HTTP caching and N+1 risks) and **gRPC** (binary Protobuf over HTTP/2—much faster and strongly typed, ideal for internal microservice-to-microservice calls).
  - *When to choose:* Default to **REST + JSON** for public web/mobile APIs; consider **gRPC** later when internal services talk heavily to each other.

- **Cursor vs Offset pagination:**
  - Choose **Offset (`Pageable`)** for small admin tables where users need numbered pages (`1, 2, 3`).
  - Choose **Cursor** for large tables, infinite feeds, and mobile lists with hundreds of thousands of rows.

## Confusion trap

### Mistake 1: "401 Unauthorized and 403 Forbidden mean the same thing."
- **Wrong idea:** Return `401` whenever any permission fails.
- **Correct idea:** `401` means *"We do not know who you are"* (missing/expired JWT or login). `403` means *"We know who you are, and you do not have permission"* (e.g., regular user trying to delete an admin record).

### Mistake 2: "Returning JPA Entities from `@RestController` is fine because it saves writing DTO classes."
- **Wrong idea:** DTOs are unnecessary boilerplate.
- **Correct idea:** Returning `@Entity` classes leaks internal fields, risks mass-assignment security bugs on `POST`/`PUT`, triggers hidden Hibernate lazy-load N+1 queries during JSON serialization, and breaks clients whenever a DB column changes.

### Mistake 3: "`POST` retries are safe as long as Hibernate handles the database insert."
- **Wrong idea:** Database transactions prevent duplicate charges across separate HTTP retries.
- **Correct idea:** A database transaction only protects a single call. Two separate HTTP `POST` retries run two separate transactions unless you explicitly enforce an **Idempotency-Key** with a unique constraint.

## Interview tip

**Interviewer question:** *"Design the core API endpoints for our order and payment service."*

**Strong answer:**
Write 3–4 concrete endpoints in the first two minutes—it immediately anchors the interview scope:
- `POST /api/v1/orders` (requires `Idempotency-Key` header -> `201 Created`)
- `GET /api/v1/users/{userId}/orders?afterId=...&limit=20` (cursor-paginated -> `200 OK`)
- `GET /api/v1/orders/{orderId}` (`200 OK` or `404 Not Found`)
- `PATCH /api/v1/orders/{orderId}` (cancel/update status -> `200 OK` or `409 Conflict`)

Show example request/response fields and immediately mention **bounded page sizes**, **DTOs**, and **idempotency keys** before waiting to be asked.

**Common follow-ups:**
- *"What happens if someone calls `GET /orders` 10,000 times per second?"* (Rate limiting with `429 Too Many Requests`, Caching, and Load Balancers)
- *"How do you keep two duplicate `POST` calls arriving simultaneously from charging twice?"* (Unique constraint on `idempotency_key` inside MySQL)

## Key takeaways

1. An API is a long-lived contract—use plural **nouns** for resources (`/users/42/orders`) and standard HTTP verbs (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`).
2. Return accurate HTTP status codes (`200`, `201`, `400`, `401`, `403`, `404`, `409`, `429`, `500`), not `200 OK` for errors.
3. **`401`** means unauthenticated (unknown user); **`403`** means authenticated but not permitted.
4. Always **paginate** list endpoints and clamp maximum page size so one call cannot overload MySQL or the network.
5. **Offset pagination** degrades on deep pages (`OFFSET 500000` scans and discards 500,000 rows); **cursor pagination** uses an indexed `WHERE id < lastId` seek for constant fast reads.
6. **`POST` is not idempotent**—require an **`Idempotency-Key`** backed by a database unique constraint for payments and order creation.
7. Never expose raw JPA `@Entity` objects; map inputs and outputs with **DTOs**, validate with `@Valid`, and centralize error formatting with `@RestControllerAdvice`.
8. Default to **REST** for web/mobile APIs; consider **gRPC** for high-throughput internal service-to-service traffic.

## Quick check

### What is the difference between 401 Unauthorized and 403 Forbidden?
`401` means authentication failed or is missing (the server does not know who the caller is). `403` means the server verified the caller's identity, but that user lacks permission for the requested action or resource.

### Why does offset pagination (`OFFSET 500000 LIMIT 20`) become slow on large tables?
MySQL still has to scan and sort through the first 500,000 matching rows only to throw them away before returning 20 rows, whereas cursor pagination (`WHERE id < lastId LIMIT 20`) seeks straight to the starting position via the index.

### Is `POST` idempotent by default, and how do you protect a payment endpoint from network retries?
No—repeating a `POST` request creates duplicate resources or duplicate charges. Require clients to send a unique `Idempotency-Key` header per payment attempt, enforce uniqueness in the database, and return the saved result on retries.

### Why should Spring Boot controllers return DTOs instead of JPA entities?
DTOs prevent exposing sensitive internal fields (like password hashes), stop Jackson from triggering accidental lazy-loading N+1 SQL queries, and decouple your public API schema from internal database table changes.

### When might a team choose gRPC or GraphQL instead of REST?
GraphQL helps when complex client screens need exact subsets of nested data in one round trip (at the cost of harder HTTP caching), while gRPC is ideal for fast, strongly typed internal communication between backend microservices.

### Why should list endpoints always enforce a maximum `limit` on the server?
Without a server-side cap (such as `Math.min(limit, 100)`), a client or attacker could pass `?limit=1000000`, forcing MySQL and Tomcat to load and serialize huge payloads and exhausting memory or bandwidth.

## Next

**Module 4: Load Balancers** — Our API contract is clean, paginated, and retry-safe—now what happens when 2,000 requests per second arrive at a single Spring Boot server that can only handle 1,000?
