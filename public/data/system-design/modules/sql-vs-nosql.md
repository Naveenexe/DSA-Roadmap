## What and why
The database choice follows from the shape of your data and how you read and write it.

## How it works
- **SQL** (MySQL, PostgreSQL): tables, joins, constraints and transactions.
- **Key-value** (Redis, DynamoDB): fast lookup by key.
- **Document** (MongoDB): JSON-like records with flexible fields.
- **Wide-column** (Cassandra): very high write volume, queries designed in advance.
- **Graph** (Neo4j): relationships are the main thing queried.

```mermaid
flowchart TD
    Q{What do you need?} -->|Transactions and joins| S[SQL]
    Q -->|Lookup by key| K[Key-value]
    Q -->|Flexible nested records| D[Document]
    Q -->|Huge write volume| W[Wide-column]
    Q -->|Many-hop relationships| G[Graph]
```

**ACID** means a transaction is atomic, consistent, isolated and durable.

## Spring Boot connection
Your JPA and MySQL setup is a good default. `@Transactional` keeps related writes together.

## Real-world example
One product often uses several: SQL for orders, Redis for sessions, a search engine for product search.

## Trade-offs
SQL gives strong guarantees but is harder to spread across machines. Many NoSQL stores scale out easily but give up some joins or guarantees.

## Confusion trap
"NoSQL is faster" is not a rule. It depends on the query and the design.

## Interview tip
Justify the choice with access patterns, not popularity.

## Quick check
### Which would you pick for money transfers?
SQL, because both sides must succeed or fail together.
### What drives the data model in Cassandra?
The queries you need to run.
