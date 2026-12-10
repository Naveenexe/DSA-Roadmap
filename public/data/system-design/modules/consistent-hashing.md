## What and why

In Modules 5 (**Caching and Redis**) and 10 (**Sharding**), we spread data across multiple machines using **Modulo Hashing**:

`server_index = hash(key) % N`.

Suppose we run **`N = 3`** distributed Redis cache servers (`S0`, `S1`, `S2`) storing `1,000,000` user profiles. Look at small numeric hashes `10` through `15`:

- `10 % 3 = 1` -> Server `S1`
- `11 % 3 = 2` -> Server `S2`
- `12 % 3 = 0` -> Server `S0`
- `13 % 3 = 1` -> Server `S1`
- `14 % 3 = 2` -> Server `S2`
- `15 % 3 = 0` -> Server `S0`

Everything spreads evenly! Now traffic grows and you add **1 new cache server** (`N` changes from **`3` to `4`**), OR `S2` crashes (`N` changes from **`3` to `2`**). Check what happens to the exact same keys under `% 4`:

- `10 % 4 = 2` (**MOVED** from `S1` -> `S2`)
- `11 % 4 = 3` (**MOVED** from `S2` -> `S3`)
- `12 % 4 = 0` (stayed on `S0`)
- `13 % 4 = 1` (stayed on `S1`)
- `14 % 4 = 2` (stayed on `S2`)
- `15 % 4 = 3` (**MOVED** from `S0` -> `S3`)

Across thousands of hashes, changing `N` from `3` to `4` (or `10` to `11`) remaps **75% to 90%+ of ALL keys** at the exact same instant!

```mermaid
flowchart TD
    CHG["Add 1 Server (N=3 -> N=4) with hash(k) % N"] --> REM["~75-90% of Keys Change Owners"]
    REM --> MISS["Sudden Mass Cache Misses in Redis"]
    MISS --> DB["Stampede Slams MySQL -> System Crash!"]
```

Why is that catastrophic? Adding a server to *reduce* load accidentally triggers a massive wave of cache misses (on caches) or forces moving 90% of terabytes across the network (on sharded stores)!

Think of guests seated around a circular clock table numbered `0` to `359` degrees, with 3 waiters standing at `0`, `120`, and `240`. Every guest is served by the next waiter clockwise. If a 4th waiter joins at `60` degrees, *only* guests sitting between `0` and `60` switch waiters—everyone else stays untouched!

**Consistent Hashing** applies that exact circle idea so adding or removing a node moves only **`~1/N`** of the keys (e.g., ~25% when scaling from 3 to 4 nodes) instead of 75–90%.

## How the Consistent Hashing Ring works step by step

Instead of taking modulo `% N`, Consistent Hashing uses a fixed giant number circle—the **Hash Ring**—from `0` to `2^32 - 1` (wrapping back around to `0` after `2^32 - 1`):

1. **Hash the servers onto the ring:** Hash each server's name or IP (`hash("ServerA")`, `hash("ServerB")`, `hash("ServerC")`) to place them at spots around the `0..2^32-1` ring.
2. **Hash each data key onto the same ring:** Hash `"user:42"` to get its position on the circle.
3. **Walk clockwise to find the owner:** Starting from the key's position, walk clockwise until you land on the first server. That server owns the key! (If you pass `2^32 - 1`, wrap past `0` to the lowest-positioned server.)

```mermaid
flowchart TD
    R["Hash Ring (0 .. 2^32 - 1 Clockwise)"] --> A["Server A (pos 100)"]
    A --> K1["Key 1 (pos 140) -> Next clockwise: Server B"]
    K1 --> B["Server B (pos 250)"]
    B --> K2["Key 2 (pos 310) -> Next clockwise: Server C"]
    K2 --> C["Server C (pos 400)"]
    C -->|"Wraps back to 0"| K3["Key 3 (pos 20) -> Next clockwise: Server A"]
```

Now trace what happens when **Server B crashes** (or we add **Server D** between A and B):
- **If Server B crashes:** Only `Key 1` (which sat between `A` and `B`) walks clockwise past the gap and lands on `Server C`! `Key 2` stays on `Server C` and `Key 3` stays on `Server A`—untouched!
- **If Server D joins at pos 180:** Only keys between `A (100)` and `D (180)` move to `Server D` (`~1/N` of total keys!). Neither `Key 2` nor `Key 3` moves!

## The uneven ring problem and Virtual Nodes (vnodes)

Basic consistent hashing works neatly in theory—until you test **3 physical servers** with a real hash function!

Because hash outputs are pseudorandom, 3 servers might accidentally cluster close together on the circle:
- `Server A` lands at degree `10`
- `Server B` lands at degree `35`
- `Server C` lands at degree `55`

Look what breaks: `Server B` owns only `25` degrees, `Server C` owns `20` degrees, and **`Server A` ends up owning `315` degrees (87% of the entire cluster's traffic!)**. Even worse, if `Server B` crashes, **100% of `Server B`'s traffic** dumps onto its single clockwise neighbor (`Server C`), potentially knocking `Server C` down in a domino cascade!

### Solution: Virtual Nodes (vnodes)
Instead of placing `Server A` on the ring **once**, place it **100 to 200 times** at different hash labels: `hash("ServerA#1")`, `hash("ServerA#2")`, ..., `hash("ServerA#200")`. Each virtual label still maps to physical `Server A`, just scattered everywhere around the ring!

```mermaid
flowchart TD
    S1["Physical Server A (Strong 16-CPU -> 200 vnodes)"] --> VN1["A#1, A#2 ... interleaved around ring"]
    S2["Physical Server B (Small 8-CPU -> 100 vnodes)"] --> VN2["B#1, B#2 ... interleaved around ring"]
    VN1 --> BAL["Balanced Key Distribution + Spread Failover"]
    VN2 --> BAL
```

Walk through the two huge benefits of **Virtual Nodes**:
1. **Even load distribution:** With 150 points per server interleaved randomly around the ring, every physical node owns ~`33%` of keys within a tight margin—and if `Server A` has twice as much RAM/CPU, you simply give `Server A` `300` vnodes and `Server B` `150` vnodes!
2. **Smooth crash recovery:** When `Server B` fails, its `150` tiny key slices scatter across *both* `Server A` and `Server C` (and every surviving node in a 20-node cluster) rather than crushing one neighbor!

## Spring Boot connection

In Spring Boot projects, you almost never implement a consistent hash ring by hand inside your controllers—your distributed cache or database client handles partitioning automatically. However, knowing **how your stack actually partitions keys** prevents surprises in production!

### Important: How Redis Cluster vs Memcached clients partition
- **Memcached / Client-Side Consistent Hashing (Ketama):** Libraries keep a sorted `TreeMap<Long, String>` of virtual nodes in JVM memory (`ring.ceilingEntry(keyHash)` finds the next clockwise server in `O(log V)` time, wrapping to `ring.firstEntry()` at the end).
- **Redis Cluster (used by Spring Boot `Lettuce` / `Jedis`):** Redis Cluster uses a related—but fixed—scheme called **Hash Slots**. Instead of a `2^32` continuous ring, Redis divides the entire keyspace into **16,384 fixed hash slots** (`slot = CRC16(key) % 16384`), and each Redis Primary node owns a subset of slots (e.g., Node 1 holds `0..5460`, Node 2 holds `5461..10922`, Node 3 holds `10923..16383`). When Node 4 joins, you migrate specific slot numbers rather than hashing everything over again!

For reference, if a custom Spring routing service ever uses a ring (say routing to custom stateful shard workers), a tiny Java `TreeMap` shows how simple the lookup data structure really is:

```java
TreeMap<Long, String> ring = new TreeMap<>();

public String getServer(String key) {
    long hash = hashFn(key);
    Map.Entry<Long, String> entry = ring.ceilingEntry(hash);
    if (entry == null) {
        entry = ring.firstEntry(); // Wrap clockwise past end of ring
    }
    return entry.getValue();
}
```

- `ring.ceilingEntry(hash)`: Finds the smallest virtual node hash `>= keyHash` in `O(log V)` time (walking clockwise!).
- `if (entry == null) entry = ring.firstEntry();`: Wraps around `0` when the key's hash sits past the largest server hash on the circle.

*(And in Spring Boot with Redis Cluster, setting `spring.data.redis.cluster.nodes=...` in `application.properties` lets Lettuce track slot ownership and cluster topology refreshes automatically!)*

## Real-world example

- **Amazon Dynamo (2007 paper) & Apache Cassandra:** Both publicly documented using consistent hashing with virtual nodes (`tokens` / `num_tokens`) so adding or replacing storage nodes in large clusters streams only minimal adjacent key ranges without stalling the cluster.
- **Content Delivery Networks (CDNs):** Large CDN PoPs use consistent hashing across edge machines inside a city so requests for `/assets/video-chunk-7.ts` always land on the same edge disk even when one cache machine restarts for maintenance—keeping edge hit rates high!

## Trade-offs

- **Advantages:** Adding or removing a node moves only `~1/N` of keys (preventing global cache stampedes); virtual nodes smooth data skew and support heterogeneous hardware weights; lookup is fast (`O(log V)`) with zero central coordinator.
- **Disadvantages:** Slightly more complex client/router state (`TreeMap` + vnode refresh when membership changes); **hot keys** (one viral celebrity key receiving 50% of all traffic) still overwhelm whichever single node owns that slot; rebalancing across shards still involves moving data over the network.
- **Alternative:** **Fixed Hash Slots** (like Redis Cluster's 16,384 slots) or a **Central Directory Service** (Zookeeper/etcd metadata table storing exact range-to-node ownership, giving deterministic rebalancing control at the cost of a coordinator).
- **When to choose:** Use Consistent Hashing (or Hash Slots) whenever partitioning **distributed caches, CDNs, or horizontally scaled key-value/storage nodes** that grow or shrink over time.

## Confusion trap

### Mistake 1: "Consistent hashing means zero keys move when you add a server."
- **Wrong idea:** Adding `Server 4` leaves 100% of existing keys untouched.
- **Correct idea:** Consistent hashing **minimizes** key movement to `~1/N` (`~25%` when adding a 4th node) instead of `75–90%` under modulo hashing. Keys inside the new node's ring slice still must migrate (or warm up as misses in a cache).

### Mistake 2: "Consistent hashing stops one super-popular key from overloading a server."
- **Wrong idea:** Virtual nodes automatically spread traffic for a single hot key across all servers.
- **Correct idea:** Every request for `product:iphone_launch` hashes to **the exact same point** on the ring and hits **the same one server**! Handling a viral single key requires **replication, local short-TTL L1 caching, or read replicas/split keys**, not consistent hashing alone.

### Mistake 3: "Redis Cluster uses a `2^32` Consistent Hashing Ring."
- **Wrong idea:** Every distributed cache works identically via Ketama rings.
- **Correct idea:** Redis Cluster uses **16,384 fixed hash slots** (`CRC16(key) % 16384`) assigned to nodes—achieving minimal key movement cleanly while making multi-key `{hash_tag}` co-location explicit.

## Interview tip

**Interviewer question:** *"We are scaling our distributed Redis/Memcached tier from 4 nodes to 5 nodes. Why shouldn't we use `hash(key) % N`, and what do you use instead?"*

**Strong answer:**
*"With `hash(key) % N`, changing `N` from 4 to 5 remaps roughly 80% of all keys, causing a massive wave of cache misses that can overload MySQL. Instead, use **Consistent Hashing with Virtual Nodes** (or **Hash Slots** in Redis Cluster)."*

Quickly clarify three points:
1. Only `~1/N` (`~20%`) of keys relocate to the new node.
2. **Virtual nodes** (`100–200` per physical server) prevent non-uniform data slices and spread failover load evenly when a node dies.
3. Hot single keys still need per-key replication or local short caching because one key still maps to one primary owner.

## Key takeaways

1. Simple modulo hashing (`hash(key) % N`) remaps **most keys** whenever `N` changes, triggering mass cache misses or painful shard migrations.
2. **Consistent hashing** maps both servers and keys onto a circular **hash ring** (`0..2^32 - 1`); each key belongs to the **next server clockwise**.
3. Adding or removing one node in a cluster of `N` nodes relocates only **`~1/N`** of keys, leaving the rest untouched.
4. Without **Virtual Nodes (vnodes)**, a small cluster suffers **uneven load** and concentrates crash traffic onto one neighbor.
5. Assigning `100–200` **virtual nodes** per physical machine balances storage/traffic evenly and supports unequal machine sizes via weights.
6. A ring lookup runs in **`O(log V)`** using a sorted map (`TreeMap.ceilingEntry` in Java) with wrap-around to `firstEntry()`.
7. **Redis Cluster** uses **16,384 fixed hash slots** (`CRC16(key) % 16384`) instead of a continuous ring to achieve clean node scaling.
8. Consistent hashing balances *key counts across servers*—it does **not** split traffic for a single viral hot key.

## Quick check

### Why does `hash(key) % N` cause trouble when adding or removing a cache server?
Changing `N` (for example from 3 to 4) changes the remainder for the vast majority of integers—remapping 75–90%+ of keys to different servers at once and triggering a storm of cache misses against the database.

### How does a Consistent Hashing Ring decide which server owns a given key?
Both server names and keys are hashed onto the same numeric circle (`0` to `2^32 - 1`). Starting at the key's position, you walk **clockwise** until reaching the first server node (wrapping around `0` if needed).

### Why do production consistent hashing rings always add Virtual Nodes instead of 1 position per server?
With only 1 position per server, random hashing creates wide uneven gaps (one server might own 70% of keys) and dumps 100% of a crashed node's keys onto a single neighbor. Giving each server 100–200 virtual positions evens out key spread and scatters failover load.

### Does Consistent Hashing mean zero keys move when scaling up from 4 servers to 5?
No. Roughly `1/N` (~20%) of keys falling immediately before the new server's position(s) still move to the new server; the other ~80% stay put.

### How does Redis Cluster partition keys across nodes compared to classic Consistent Hashing?
Redis Cluster splits keys into **16,384 fixed hash slots** (`CRC16(key) % 16384`) and assigns slot ranges to each Primary node, allowing specific slots to move cleanly when nodes join or leave without re-hashing everything.

### If one viral celebrity key gets 50,000 reads/sec, does Consistent Hashing with Virtual Nodes split those reads across servers?
No. Every request for that exact key still produces the exact same hash and lands on the exact same virtual node/owner server—solving hot keys requires caching/replicas/read-copies of that key.

## Next

**Module 12: Back-of-the-Envelope Estimation** — You now have all Stage 1 building blocks (Load Balancers, Redis, CDNs, SQL/NoSQL, Indexes, Replicas, Sharding, Consistent Hashing). Next, let's learn 2-minute rounded mental math so you know **when** a feature actually needs 1 server vs 10 shards—and enter Stage 2 (Distributed Systems) ready to design at scale.
