## What and why
Match riders with nearby drivers and track trips.

## How it works
These are illustrative design assumptions, not any company's actual internals.

**Requirements:** location updates, matching, trip states, fares.

**Estimates (assumed):** 100,000 active drivers updating every 4 seconds = 25,000 writes a second.

**API:** `POST /rides`, location stream over a persistent connection.

**Data model:** `trips`, `drivers`; live positions in an in-memory geo index.

**Deep dive:** Divide the map into cells (geohash, or H3 which Uber published) and search nearby ones. Assign a driver with an atomic state change so two riders cannot get the same driver. Model trips as a state machine.

```mermaid
flowchart LR
    D[Driver] --> L[Location service] --> G[(Geo index)]
    R[Rider] --> M[Matching service] --> G
    M --> T[(Trips DB)]
    M --> D
```

## Spring Boot connection
Redis geospatial commands via Spring Data Redis.

## Real-world example
Uber open-sourced the H3 hexagonal grid.

## Trade-offs
In-memory locations are fast but can be rebuilt only from new updates.

## Confusion trap
Writing every location to the main database overloads it.

## Interview tip
Separate location tracking from trip records.

## Quick check
### Why use map cells?
To search only nearby drivers.
### How avoid double assignment?
Atomic status update.
