## What and why
One server has limited capacity and is a single point of failure. A load balancer spreads requests across several servers.

## How it works
```mermaid
flowchart TD
    U[Users] --> LB[Load balancer]
    LB --> S1[Server 1]
    LB --> S2[Server 2]
    LB --> S3[Server 3]
    S1 --> DB[(Database)]
    S2 --> DB
    S3 --> DB
```

- **Round robin:** each server in turn.
- **Least connections:** the server with the fewest active connections. Useful when request durations vary.
- **IP hash:** the same client address tends to reach the same server.
- **Health checks:** servers that fail them stop receiving traffic.
- **Layer 4** balances by IP and port. **Layer 7** reads HTTP, so it can route `/api` and `/images` differently.

## Spring Boot connection
Keep servers **stateless**: no sessions or uploaded files stored on one machine. Use JWT or a shared session store in Redis. Point health checks at `/actuator/health` and set `server.shutdown=graceful`.

## Real-world example
Large sites run several load balancers, often with DNS spreading users across regions. Nginx, HAProxy and AWS Application Load Balancer are common choices.

## Trade-offs
You gain capacity and survive a server failure. You pay for more machines and harder debugging. The balancer itself needs a standby, and the database is still shared.

## Confusion trap
Adding servers does not fix a slow database.

## Interview tip
Say "stateless application servers behind a load balancer with health checks", and mention how the balancer avoids being a single point of failure.

## Quick check
### Why should application servers be stateless?
Any server can then handle any request, so servers can be added or removed freely.
### When is least connections better than round robin?
When some requests take much longer than others.
