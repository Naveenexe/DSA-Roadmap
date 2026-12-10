## What and why
An API is the contract between your server and its clients. It is hard to change once others depend on it.

## How it works
- Name resources with nouns: `/users/42/orders`.
- `GET` reads, `POST` creates, `PUT` replaces, `PATCH` changes part, `DELETE` removes.
- Return meaningful status codes: 200, 201, 400, 401, 403, 404, 409, 429, 500.
- **Paginate** lists. Offset pagination is simple but slows down on deep pages. Cursor pagination ("items after id 500") stays fast with an index.
- **Idempotency:** repeating a request has the same effect as sending it once. `GET`, `PUT` and `DELETE` should be idempotent. For payments sent with `POST`, accept an idempotency key.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant D as Database
    C->>A: POST /payments with key abc
    A->>D: Save payment and key abc
    A--xC: Response lost
    C->>A: Retry with key abc
    A->>D: Key abc already used?
    D-->>A: Yes, return saved result
    A-->>C: Same result, charged once
```

## Spring Boot connection
Use `ResponseEntity` for status codes, `@Valid` for input checks, `@RestControllerAdvice` for one error format and `Pageable` for pagination. Return DTOs, not JPA entities.

## Real-world example
Payment providers such as Stripe support idempotency keys so that a retried request does not charge twice.

## Trade-offs
REST is simple and cache-friendly. GraphQL lets clients choose fields but makes caching and cost control harder. gRPC is fast and typed, mostly used between services.

## Confusion trap
401 means "we do not know who you are". 403 means "we know, and you are not allowed".

## Interview tip
Write three or four endpoints early in a design round. It fixes the scope.

## Quick check
### Why is cursor pagination better for large lists?
It seeks directly to a position using an index instead of skipping many rows.
### Is POST idempotent by default?
No. Use an idempotency key when duplicates would cause harm.
