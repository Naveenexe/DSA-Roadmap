## What and why

In our previous case study (Netflix), availability dominated everything—showing slightly older recommendations never hurts a movie night. Now design **Amazon**: a full online marketplace uniting **product search**, **persistent shopping carts**, **checkout & payments**, and **strict inventory management**.

Look closely at the sharp tension inside e-commerce:
- **99% of traffic is read-heavy browsing (`GET /products`)** peaking **20x** during Diwali or Prime Day flash sales—perfect for aggressive Redis + Elasticsearch caching!
- **1% of traffic is checkout (`POST /orders`)**, where **eventual consistency breaks completely**: if `1` limited-edition phone remains in stock (`available = 1`) and `500` shoppers tap **Buy Now** at 12:00:00 PM, letting `2` shoppers pay creates **overselling**, angry cancellations, and refund messes!

Separating fast, scalable browsing from **atomic SQL inventory reservations**, **expiring unpaid holds**, and **immutable historical order snapshots** makes online shopping rock-solid. All scale numbers below are **illustrative design assumptions**, not Amazon's private internal specs.

## Functional and non-functional requirements

### Functional requirements
1. **Product Catalog & Search:** Search keywords, filters, ratings, and view detailed product pages quickly.
2. **Persistent Shopping Cart:** Add, update, and keep cart items across phone and desktop sessions.
3. **Checkout & Atomic Stock Reservation:** Reserve stock cleanly, capture payment with `Idempotency-Key`, and **never oversell**.
4. **Reservation Expiry:** Automatically release reserved stock back to `available` if a buyer fails or abandons payment.
5. **Immutable Order History:** Freeze exact purchase-time prices on order line items even if seller prices change tomorrow.

### Non-functional requirements
- **Massive flash-sale reads:** Absorb `20x` spikes cleanly via caching and CDN (`< 100 ms` catalog load).
- **Strong consistency on inventory & payments:** `available >= 0` invariant must **never** violate under concurrency.
- **High availability on Carts & Browsing (`AP`):** Remember Amazon's Dynamo insight—a user adding to cart should rarely see an error during partial faults!

## Estimation with arithmetic

Let's size our **assumed** e-commerce platform:
- **Product views:** Assume **10 million product views/day**.
  - `10,000,000 / 86,400 ≈` **`116 views/sec`** average (`~115/sec`).
  - During a **20x flash sale**, browsing spikes to **`~2,300 views/sec`** (or `50k+/sec` for mega-marketplaces!).
- **Order checkouts (assume 2% browse-to-buy conversion):**
  - `200,000 orders/day` -> **`~2.3 orders/sec`** average (`20x` sale peak ≈ **`~46–100 orders/sec`**, concentrated heavily onto a handful of flash-sale SKUs!).
- **Catalog storage:**
  - Assume `20 million` SKUs × `2 KB` JSON metadata = **`40 GB`** (`~10 GB` for the active hot 25% fits cleanly in Redis Cluster!). Images live separately in **S3 + CDN**.

## API design

1. **Search / browse products:** `GET /api/v1/products?q=headphones&cursor=...` and `GET /api/v1/products/{productId}`.
2. **Update cart:** `PUT /api/v1/cart/items` -> `{ "productId": 9012, "qty": 1 }`.
3. **Checkout & create order (requires `Idempotency-Key`!):** `POST /api/v1/orders`

```json
// Request
{ "cartId": "c_881", "addressId": 44, "paymentMethodToken": "tok_4242" }

// Response (201 Created, or 409 Conflict if stock == 0)
{ "orderId": 551029, "status": "CONFIRMED", "totalCents": 249900 }
```

## Data model

Look closely at two critical columns (`inventory.available` with a `CHECK`, and `order_items.unit_price_cents` snapshot!):

```sql
CREATE TABLE products (
    product_id BIGINT PRIMARY KEY,
    title VARCHAR(255) NOT NULL,
    current_price_cents INT NOT NULL,
    image_cdn_url VARCHAR(512)
);

CREATE TABLE inventory (
    product_id BIGINT PRIMARY KEY,
    available INT NOT NULL,
    reserved INT NOT NULL DEFAULT 0,
    CONSTRAINT chk_non_negative CHECK (available >= 0 AND reserved >= 0)
);

CREATE TABLE orders (
    order_id BIGINT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    status VARCHAR(24) NOT NULL,          -- PENDING_PAYMENT, CONFIRMED, CANCELLED
    total_cents INT NOT NULL,
    idempotency_key VARCHAR(64) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uk_user_idem (user_id, idempotency_key)
);

CREATE TABLE order_items (
    id BIGINT PRIMARY KEY,
    order_id BIGINT NOT NULL,
    product_id BIGINT NOT NULL,
    qty INT NOT NULL,
    unit_price_cents INT NOT NULL,        -- SNAPSHOT at checkout! Future price edits NEVER change old orders!
    INDEX idx_order (order_id)
);
```

## Simple design

Initially, a single Spring Boot app talks to one MySQL database holding `products`, `cart`, `inventory`, and `orders`:

```mermaid
flowchart TD
    U["Shopper"] --> App["Spring Boot Shop App"]
    App --> DB[("Single MySQL DB")]
```

## What breaks as traffic grows

At `20x` flash-sale peaks, four painful failures shatter the simple design:

1. **Overselling via racy read-then-write:** Two shoppers read `available = 1` in Java, both check `if (qty <= available)`, and both decrement `1 - 1 = 0` or `-1`, selling the last phone twice!
2. **Stale cache during checkout:** Serving `GET /products/901` from Redis (`10s` old) is fine for browsing, yet checking stock against cached Redis during checkout sells already-sold-out items!
3. **Abandoned carts locking stock:** If `Put in Cart` reserved inventory, 5,000 window shoppers clicking `Add to Cart` at 12:00 PM lock every phone in the warehouse without buying! Even at checkout, if payment fails/times out, reservations held forever freeze real stock!
4. **Catalog search & views starving checkouts:** Running `2,300/sec` product searches against the same MySQL primary handling `inventory` locks slows orders to a crawl.

## Final architecture

Isolate **Read/Discovery (`Elasticsearch + Redis + S3/CDN`)**, **High-Availability Carts (`KV Store / Redis`)**, and **Strong Checkout (`Orders + Inventory Conditional SQL + Payment Saga + Outbox Kafka`)**:

```mermaid
flowchart TD
    U["Shoppers"] --> GW["API Gateway (Rate Limit)"]
    GW --> Cat["Catalog & Search"] --> ES[("Elasticsearch + Redis + CDN")]
    GW --> Cart["Cart Service"] --> KV[("Redis / Dynamo-style KV Carts")]
    GW --> Ord["Order & Checkout Service"] --> DB[("Sharded Orders & Inventory DB")]
    Ord --> Pay["Payment Service"]
    Ord -->|"Outbox Events"| K[("Kafka Event Bus")]
    K --> Email["Email & Warehouse Fulfillment"]
```

## Deep dive 1: Preventing overselling + Expiring unpaid stock reservations

Why does **atomic conditional SQL** beat Java `read-then-write` completely? Look at the single SQL statement executed inside `@Transactional`:

`UPDATE inventory SET available = available - :qty, reserved = reserved + :qty WHERE product_id = :pid AND available >= :qty`

In InnoDB, `UPDATE` acquires an exclusive row lock on `product_id = :pid`, checks `available >= :qty` atomically **at the exact moment of update**, and returns **`rowsAffected = 1`** (success) or **`0`** (out of stock!). Two concurrent checkouts can **never** both win the last unit!

Now trace the full **Reserve -> Pay -> Confirm or Expire** pipeline:

```mermaid
sequenceDiagram
    participant U as Shopper
    participant O as Order Service
    participant Inv as Inventory DB
    participant P as Payment Service
    U->>O: POST /orders (Idempotency-Key)
    O->>Inv: Atomic UPDATE: available -= qty, reserved += qty WHERE available >= qty
    alt rowsAffected == 0
        Inv-->>O: 0 rows updated!
        O-->>U: 409 Conflict (Out of Stock!)
    else rowsAffected == 1
        O->>P: Charge payment (with Idempotency-Key)
        alt Payment OK
            P-->>O: Charged!
            O->>Inv: Confirm: reserved -= qty (Order CONFIRMED!)
        else Payment Fails / Timeout (or 15-min TTL expires!)
            O->>Inv: Release: available += qty, reserved -= qty (Order CANCELLED!)
        end
    end
```

And notice **when** we reserve stock: **ONLY when clicking Checkout (`POST /orders`), NEVER on `Add to Cart`**! Reserving at Checkout plus a **`15-minute` reservation expiration job** (or delayed Kafka message) ensures unpaid abandoned checkouts smoothly return stock to `available` instead of locking shelves empty!

## Deep dive 2: Caching catalog cleanly + Flash-sale contention + Price snapshots

Look at three essential e-commerce details:

1. **Cache Reads vs Authoritative Checkout:** Cache `products` descriptions, images (S3+CDN), and approximate `"In Stock"` badges heavily in Redis/Elasticsearch so `2,300+ views/sec` barely touch SQL. At Checkout, **bypass the cache** and read authoritative `products.current_price_cents` + update `inventory` straight on MySQL—and copy `current_price_cents` into `order_items.unit_price_cents` forever!

```mermaid
flowchart TD
    Browse["20x Flash Views (GET /products)"] --> Cache["Redis + CDN + Elasticsearch (Fast AP!)"]
    Buy["Checkout (POST /orders)"] -->|"Bypass cache -> Snapshot price + Atomic stock"| DB[("Authoritative Orders + Inventory DB")]
```

2. **What if `50,000` buyers click Buy on 1 flash-sale iPhone at 12:00:00 PM?** All `50,000` SQL `UPDATE` queries contend on **one single row lock (`product_id = 901`)**! Fix hot-SKU row contention with two techniques:
   - **Pre-gate in Redis (`DECR`):** Keep an approximate atomic counter in Redis; reject obvious sold-out excess in `0.5 ms` before touching MySQL!
   - **Split-row inventory (Inventory Sharding):** Split `1,000` flash-sale units across `10` sub-rows (`901#0..901#9`, `100` units each) picked randomly by request—cutting MySQL row-lock contention **10x**!

## Failure handling

```mermaid
flowchart TD
    Err["Failure Paths"] --> E1["Payment crashes after stock reserved -> 15m Delay Sweeper returns stock to available"]
    Err --> E2["Order repeats on shaky 4G -> UNIQUE(user_id, idempotency_key) prevents double stock deduction"]
    Err --> E3["Seller drops product price tomorrow -> order_items.unit_price_cents preserves original receipt"]
```

1. **Abandoned payment hold:** Any `PENDING_PAYMENT` order older than `15 minutes` is swept by a scheduled job (guarded by ShedLock) or delay queue, executing an idempotent release (`available += qty, reserved -= qty`) and marking the order `CANCELLED`.
2. **Duplicate checkout tap:** `UNIQUE(user_id, idempotency_key)` guarantees retrying `POST /orders` never deducts inventory twice.
3. **Cart resilience:** Store carts in an AP key-value store (Redis + async DB snapshot) so `Add to Cart` stays responsive even under heavy sale load.

## How to present it in a 45-minute interview

- **0–5 min:** Clarify search/browse vs cart vs checkout, **zero overselling**, historical price snapshots, and flash-sale spikes (`20x`).
- **5–10 min:** Quick math (`10M views/day ≈ 115/s`, `20x` flash `~2,300+/s` reads vs ~`50–100/s` checkouts concentrated on hot SKUs).
- **10–25 min:** Draw **Catalog/Search (`Elasticsearch + Redis + CDN`)**, **Cart (`KV Store`)**, and **Checkout (`Orders + Inventory DB + Payment + Kafka Outbox`)**.
- **25–38 min:** Deep dive into **Atomic Conditional `UPDATE inventory ... WHERE available >= qty`**, **reserve-at-checkout + 15-min expiry release** (never reserve on Add-to-Cart!), and **`unit_price_cents` immutable snapshot** on `order_items`.
- **38–45 min:** Mention **hot-SKU split inventory rows / Redis pre-gating** during flash sales, `Idempotency-Key` checkout safety, and Cart vs Inventory CAP differences!

## Spring Boot connection

Inside Spring Boot `@Transactional`, perform the atomic stock update and inspect the returned updated row count (`1` vs `0`):

```java
@Service
public class InventoryOrderService {

    private final InventoryRepository invRepo;
    private final ProductRepository productRepo;
    private final OrderRepository orderRepo;

    public InventoryOrderService(
            InventoryRepository invRepo,
            ProductRepository productRepo,
            OrderRepository orderRepo) {
        this.invRepo = invRepo;
        this.productRepo = productRepo;
        this.orderRepo = orderRepo;
    }

    @Transactional
    public OrderEntity reserveAndCreatePendingOrder(long userId, long productId, int qty, String idemKey) {
        // 1. Atomic conditional decrement: 0 updated means insufficient stock!
        int updated = invRepo.reserveStock(productId, qty);
        if (updated == 0) {
            throw new OutOfStockException("Product " + productId + " is out of stock");
        }
        // 2. Snapshot current authoritative price onto order_items so future edits never mutate history!
        ProductEntity product = productRepo.findById(productId).orElseThrow();
        OrderEntity order = OrderEntity.pending(userId, qty * product.getCurrentPriceCents(), idemKey);
        order.addLineItem(productId, qty, product.getCurrentPriceCents());
        return orderRepo.save(order);
    }
}
```

Line by line:
- `invRepo.reserveStock(productId, qty)` executes `@Modifying @Query("UPDATE InventoryEntity i SET i.available = i.available - :qty, i.reserved = i.reserved + :qty WHERE i.productId = :pid AND i.available >= :qty")`—zero Java race condition!
- Checking `updated == 0` catches concurrent depletion immediately inside the ACID transaction and rejects with `409 Conflict`.
- `order.addLineItem(..., product.getCurrentPriceCents())` freezes the exact purchase-time unit price permanently inside `order_items`.

## Real-world example

**Amazon** famously published the **Dynamo** paper in 2007 directly motivated by keeping the **Shopping Cart ("always writable" AP behavior)** available even during partial datacenter failures—while separating strict, transactional checkout/inventory workflows where overselling cannot occur. The Spring Boot + Elasticsearch + Redis + conditional SQL inventory design above is an **illustrative design** built from standard distributed primitives.

## Trade-offs

| Decision | Chosen Approach | Alternative | Trade-off |
| :--- | :--- | :--- | :--- |
| Stock locking | **Atomic conditional SQL `UPDATE` at Checkout** | Reserve when adding to Cart | Avoids bots locking all stock in unpaid carts; slight risk of sell-out while shopper browses cart |
| Reservation cleanup | **15-min expiry sweeper returning `reserved -> available`** | Lock indefinitely until manual cancel | Reclaims abandoned checkout stock cleanly; requires idempotent release guards |
| Historical prices | **Copy `unit_price_cents` onto `order_items`** | `JOIN products.price` on invoice read | Past receipts remain 100% accurate forever despite catalog discounts or inflation |

## Confusion trap

### Mistake 1: Read-then-write stock check in Java without an atomic SQL condition
**Wrong idea:** "`if (inv.getAvailable() >= qty) { inv.setAvailable(inv.getAvailable() - qty); repo.save(inv); }` inside `@Transactional` prevents overselling."
**Correct idea:** Under MySQL's default `REPEATABLE READ`, two concurrent transactions both read `available = 1` simultaneously and **both succeed**, writing `available = 0` twice (`oversold!`). Always use **`WHERE available >= :qty`** (or `SELECT ... FOR UPDATE` / optimistic `@Version` retry).

### Mistake 2: Reserving stock the moment a user clicks "Add to Cart"
**Wrong idea:** "Decrement `available` when someone adds an item to their cart so nobody steals it while they browse."
**Correct idea:** Millions of users add items to carts and abandon them for weeks—or bots run scripts adding all `500` flash-sale units into carts to freeze out competitors! Reserve stock **at Checkout initiation** with a short `10–15 min` expiration timer.

### Mistake 3: Joining live `products.current_price` when displaying past orders
**Wrong idea:** "Normalize `order_items` cleanly by storing only `product_id` and `qty`, and look up `products.price` when printing receipts."
**Correct idea:** The moment the seller raises or discounts that product next Tuesday, every historical invoice in customer accounts changes retroactively! Always snapshot **`unit_price_cents`** straight on `order_items`.

## Interview tip

Zero in fast on **Checkout + Inventory + Historical Price Snapshots**:
> While **Catalog & Search** absorb `20x` flash-sale reads via **Elasticsearch, Redis, and CDN** and **Carts** stay highly available in KV storage, **Checkout** enforces strict correctness: reserve stock **at checkout (never on Add-to-Cart)** using one **atomic conditional SQL update (`WHERE available >= qty`)** so concurrent buyers never oversell, stamp `unit_price_cents` permanently on `order_items`, and trigger a `15-minute` reservation expiration sweeper if payment fails or times out. For mega flash-sale SKUs, split stock across `10` sub-rows or pre-gate sold-out excess in Redis.

Follow-up question to expect:
- *"What if two users pay with `Idempotency-Key` or payment succeeds 1 second AFTER the 15-minute reservation expired?"* Check `order.status == PENDING_PAYMENT` atomically before marking `CONFIRMED`; if already `CANCELLED` by expiry, trigger a compensating **refund** instead of shipping unreserved stock!

## Key takeaways

1. E-commerce blends **high-scale cached browsing (`Elasticsearch + Redis + CDN`)** with **strict transactional checkout (`MySQL + Inventory`)**.
2. Prevent overselling with an **atomic conditional SQL update** (`SET available = available - qty WHERE product_id = ? AND available >= qty`), checking `rowsAffected == 1`.
3. Reserve stock at **checkout** (never on `Add to Cart`) and automatically release unpaid reservations after `10–15 minutes`.
4. Always store **`unit_price_cents` snapshot** on `order_items` so later catalog price changes never alter historical receipts.
5. For hot flash-sale SKUs causing single-row lock contention, pre-gate in Redis or shard stock across multiple inventory sub-rows (`sku#0..9`).
6. Keep Carts highly available (`AP` KV storage) and enforce `UNIQUE(user_id, idempotency_key)` on `POST /orders`.

## Quick check

### How is overselling prevented when 500 users buy the last item at the exact same millisecond?
By executing an **atomic conditional SQL update** (`UPDATE inventory SET available = available - :qty WHERE product_id = :id AND available >= :qty`) and verifying `rowsAffected == 1`—never a racy Java read-then-write!

### Why store `unit_price_cents` directly on `order_items` instead of joining `products.price`?
Because sellers change product prices over time; snapshotting `unit_price_cents` on `order_items` guarantees old order receipts and refund calculations stay permanently accurate.

### Why shouldn't inventory be decremented when a shopper clicks "Add to Cart"?
Shoppers frequently abandon carts without buying, and bots could lock all flash-sale stock effortlessly; reserving at Checkout with a short TTL (`~15 minutes`) protects real inventory availability.

### What happens if a shopper clicks Checkout, reserves stock, and closes the browser before paying?
A delayed expiration job or `@Scheduled` sweeper checks `PENDING_PAYMENT` reservations past `15 minutes`, transitions them to `CANCELLED`, and atomically restores `reserved -> available`.

### How can you reduce database row-lock contention on 1 viral flash-sale SKU?
Pre-gate sold-out bursts with fast Redis counters and/or split that SKU's stock across `N` logical inventory buckets (`sku#0..sku#9`), distributing row locks 10x!

### Which parts of Amazon favor high availability (AP) vs strong consistency?
Product browsing, search, and **Shopping Carts** favor high availability (`AP`), whereas **Inventory reservation and Payment capture** require strong transactional correctness.

## Next

Next: **Google Drive** — Amazon kept structured inventory rows and order snapshots strictly in SQL; now let's design cloud file synchronization (`Google Drive` / `Dropbox`), handling **50 PB of user files**, syncing **only changed chunks** across devices, resuming dropped uploads, and resolving offline version conflicts safely!
