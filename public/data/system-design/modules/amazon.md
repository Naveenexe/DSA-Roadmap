## What and why
An online shop with catalogue, cart, orders and inventory.

## How it works
These are illustrative design assumptions, not any company's actual internals.

**Requirements:** search, cart, checkout, no overselling.

**Estimates (assumed):** 10 million product views a day is about 115 a second; sales may be 20 times.

**API:** `GET /products`, `PUT /cart/items`, `POST /orders`.

**Data model:** `products`, `inventory(product_id, available)`, `orders`, `order_items`.

**Deep dive:** Reserve stock atomically: `UPDATE inventory SET available = available - 1 WHERE product_id = ? AND available > 0`. Expire unpaid reservations. Keep the price on the order line. Catalogue reads can be cached; stock at checkout cannot be stale.

```mermaid
flowchart LR
    U[User] --> G[Gateway]
    G --> C[Catalogue and search]
    G --> Ca[Cart]
    G --> O[Orders]
    O --> I[(Inventory)]
    O --> P[Payment]
    O --> K[(Events)]
```

## Spring Boot connection
Check the updated row count inside `@Transactional`.

## Real-world example
Amazon's Dynamo paper grew from the need for a highly available store, including carts.

## Trade-offs
Reserving early avoids disappointment but can lock stock unused.

## Confusion trap
Read-then-write on stock without a condition oversells.

## Interview tip
Focus on checkout and inventory.

## Quick check
### How is overselling prevented?
A conditional atomic update.
### Why store price on the order?
Later price changes must not alter old orders.
