## What and why

In our previous lesson on CAP Theorem, we saw that distributed data stores must balance **Consistency** against **Availability** during a network split, and balance **Latency** against **Consistency** when the network is healthy (PACELC). Reading from an asynchronous database replica already exposes replication lag.

In interviews and design reviews, beginners often say *"Make the database consistent"* or *"Make it eventually consistent."* Both phrases leave out the details engineers need. **What exact promise does the reader get after a write finishes?**

A **consistency model** is that promise. It defines the contract between your storage system and your application about which value a read returns after writes happen across machines.

What breaks if we skip picking the right consistency model per feature? Either you force slow global locks on harmless screens like a social feed (hurting latency and uptime), or you serve stale replica data on critical flows like seat booking or a user's own profile edits (causing lost updates, double bookings, and confused users).

## The consistency spectrum from Strong to Eventual

Imagine a stadium scoreboard updated by one scorekeeper while fans look at three separate TV screens connected by wires of different lengths. Depending on how tightly those screens synchronize, readers experience different guarantees.

```mermaid
flowchart TD
    S["Strong (Linearizable): Everyone sees latest write at once"] --> C["Causal: Effects never appear before their causes"]
    C --> Sess["Session guarantees: Read-Your-Writes + Monotonic Reads"]
    Sess --> E["Eventual: Copies converge once writes pause"]
```

Let's define each model cleanly and trace what breaks without it:

1. **Strong consistency (linearizability):** Once a write succeeds, *every* subsequent read from *any* user on *any* node returns that new value (or a newer one). Nobody ever sees stale data. Example: checking out the last concert ticket in seat `A12`. What new problem does it create? Nodes must coordinate before answering reads or writes, adding network latency and reducing availability during partitions.
2. **Eventual consistency:** If writes stop, all replicas eventually converge to the exact same value. Until they catch up, two readers might see different answers (`99 Likes` on Replica 1 vs `100 Likes` on Replica 2). Remember: "eventual" makes **no promise about how fast** replicas converge—usually milliseconds, sometimes seconds during a traffic spike.
3. **Read-your-writes consistency:** Even if other users wait 1 second to see your update, **you** immediately see every change *you* just saved. Without this, imagine Rahul edits his bio, hits Save, gets `"Saved!"`, reloads the page, lands on a lagging replica, and sees his old bio! Rahul assumes your app lost his work and clicks Save three more times.
4. **Monotonic reads:** For a single user, data never appears to **move backward in time**. Suppose Replica 1 has the newest comment (`v5`) while Replica 2 lags at `v4`. If Rahul reads `v5` from Replica 1 and refreshes five seconds later hitting Replica 2, the comment disappears! Monotonic reads guarantee that once you read `v5`, future reads return `v5` or newer.
5. **Causal consistency:** Events that depend on each other (**cause -> effect**) appear in order for everyone, while unrelated events can arrive in any order. Example: Alice posts `"Who wants coffee?"`, and Bob replies `"Count me in!"`. Without causal ordering across replicas, Charlie could see Bob's reply before Alice's question exists—making zero sense.

Look at how a simple profile update behaves without read-your-writes or monotonic reads:

```mermaid
sequenceDiagram
    participant U as User
    participant P as Primary DB
    participant R1 as Replica 1 (caught up)
    participant R2 as Replica 2 (lagging 300ms)
    U->>P: Update Name = Rahul
    P-->>U: Saved (200 OK)
    U->>R2: Refresh profile
    R2-->>U: Old name: John (violates read-your-writes)
    P->>R1: Replicate Rahul
    U->>R1: Open settings
    R1-->>U: New name: Rahul
    P->>R2: Replicate later...
    U->>R2: Reload page
    R2-->>U: Old name: John (time goes backward!)
```

Notice both failures in this sequence: first the user immediately lost their own edit on `R2` (violating read-your-writes), then saw `Rahul` on `R1` followed by `John` again on `R2` (violating monotonic reads).

## How quorums work: the N, W, R rule

Leaderless and distributed stores such as Amazon Dynamo-style databases and Apache Cassandra let you tune consistency per operation using **quorums**. Think of a quorum as a minimum group of agreeing nodes.

Three small numbers define every quorum setup:

- **`N`:** Total number of replica nodes storing copies of a key (for example, `N = 3`).
- **`W`:** Number of nodes that must acknowledge a **write** before the client hears `"Success"`.
- **`R`:** Number of nodes queried on a **read** before picking the newest answer.

The golden quorum overlap formula is:

`W + R > N`

When `W + R` is strictly greater than `N`, the set of nodes written (`W`) and the set of nodes read (`R`) **must overlap on at least one machine**—just like two teams of 2 players picked from a 3-person squad always share at least 1 player in common.

```mermaid
flowchart TD
    Write["Write (W=2): Ack from N1 and N2"] --> N1["Node 1 (has v2)"]
    Write --> N2["Node 2 (has v2 - OVERLAP!)"]
    Read["Read (R=2): Query N2 and N3"] --> N2
    Read --> N3["Node 3 (still has v1)"]
```

Walk through small numbers with `N = 3` replicas (`Node 1`, `Node 2`, `Node 3`):

1. **Balanced strong quorum (`W = 2, R = 2`):** `2 + 2 = 4 > 3`. Write updates `Node 1` and `Node 2` to `v2`. Read queries `Node 2` (`v2`) and `Node 3` (`v1`). Because `Node 2` sits in the overlap and holds a newer version number (`v2 > v1`), the coordinator returns `v2` and repairs `Node 3` in the background (**read repair**). One dead node does not stop either reads or writes!
2. **Fast writes, slower reads (`W = 1, R = 3`):** Writes return as soon as `1` replica saves (`W = 1`), very fast, while reads check all `3` replicas (`R = 3`). Still `1 + 3 = 4 > 3`, though if 1 node is down, `R = 3` fails!
3. **Fast reads, slower writes (`W = 3, R = 1`):** Writes wait for all `3` nodes, while reads ask any `1` node (`3 + 1 = 4 > 3`).
4. **Weak / eventual quorum (`W = 1, R = 1`):** `1 + 1 = 2 <= 3`. No overlap guaranteed—fastest latency, yet reads can miss the latest write until async sync catches up.

What new problem does quorum math NOT solve by itself? **Clock skew and concurrent writes.** If two clients write simultaneously using physical wall clocks whose clocks differ by `20 ms`, picking "highest timestamp" can pick the wrong winner, or sloppy quorums during partitions can skip overlap—which is why quorum systems use version vectors or consensus logs when strict linearizability is required.

## Spring Boot connection

In Spring Boot with MySQL primary-replica routing (recall **Database Replication** from Stage 1), you get **read-your-writes** and **monotonic reads** cleanly without slowing down all global traffic.

1. **Read-your-writes pattern:** Whenever a user submits a profile write (`POST`/`PUT`), record a short marker `"recent-write"` in Redis (say, for `5 seconds`—longer than normal replication lag) or pass a replica lag token. For the next `5 seconds`, route *only that user's* reads to the **Primary** database, while everyone else continues reading from Replicas.
2. **Monotonic reads pattern:** Route each user consistently to the *same* replica (for example, hash `userId % replicaCount` inside a custom routing key or sticky session) so they never bounce from an up-to-date replica back to a lagging one.

```java
@Service
public class ProfileService {

    private final UserProfileRepository repo;
    private final StringRedisTemplate redis;

    public ProfileService(UserProfileRepository repo, StringRedisTemplate redis) {
        this.repo = repo;
        this.redis = redis;
    }

    @Transactional
    public void updateBio(long userId, String newBio) {
        repo.updateBioOnPrimary(userId, newBio);
        // Pin this user's reads to Primary for 5s so they see their own edit.
        redis.opsForValue().set("rw:user:" + userId, "1", Duration.ofSeconds(5));
    }

    public UserProfileDto getProfile(long viewerId, long targetUserId) {
        boolean viewerJustEdited = Boolean.TRUE.equals(
            redis.hasKey("rw:user:" + viewerId)
        );
        if (viewerJustEdited && viewerId == targetUserId) {
            // Reads Primary via AbstractRoutingDataSource context.
            return DbRouteContext.onPrimary(() -> repo.findProfile(targetUserId));
        }
        // Sticky replica choice avoids bouncing between caught-up and lagging nodes.
        return DbRouteContext.onReplica(viewerId, () -> repo.findProfile(targetUserId));
    }
}
```

Line by line:
- `updateBio` writes to the Primary inside `@Transactional` and sets a 5-second flag `rw:user:{userId}` in Redis.
- `getProfile` checks if the viewer edited their own profile within the last 5 seconds; if yes, `DbRouteContext.onPrimary` routes the read to Primary so read-your-writes always holds.
- Otherwise, `DbRouteContext.onReplica(viewerId, ...)` picks a consistent replica keyed by `viewerId`, preserving monotonic reads for free.

## Real-world example

Think about how real applications apply **different consistency models to different features** inside one product:

- **Flight or concert seat booking (Strong consistency):** Two travelers click the last aisle seat `14C` within `50 ms`. Eventual consistency would sell seat `14C` twice! This feature requires strong consistency (single primary lock or consensus quorum) even if booking takes `120 ms` instead of `5 ms`.
- **Social post like counts (Eventual consistency):** When a celebrity post hits `100,000` likes, Alice seeing `98,410` while Bob sees `98,415` two seconds later harms nobody. Eventual consistency lets view counters scale cheaply across global read caches.
- **Updating your own Instagram/LinkedIn bio (Read-your-writes):** Millions of strangers can wait `500 ms` to see your updated job title, yet *you* must see it immediately upon refresh.
- **Slack or WhatsApp message threads (Causal consistency):** In an **illustrative chat design**, message IDs or parent timestamps ensure a reply never displays above the question it answers.

## Trade-offs

| Consistency Model | Advantages | Disadvantages | Best Fit |
| :--- | :--- | :--- | :--- |
| Strong (Linearizable) | Simplest mental model; zero stale reads | Higher write/read latency; fails or stalls during partitions | Bank balances, inventory/seat booking, uniqueness checks |
| Causal / Session (Read-Your-Writes, Monotonic) | Fast replica reads; avoids confusing user glitches | Needs routing state, session tokens, or causal metadata | User profiles, comments, shopping carts, chat threads |
| Eventual | Lowest latency; highest uptime during network splits | Readers see temporarily stale or conflicting values; zero convergence SLA | Like counters, view metrics, analytics, product catalog caches |

## Confusion trap

### Mistake 1: "Eventual consistency promises data syncs within 1 second"
**Wrong idea:** "Eventual consistency guarantees all replicas match within a few hundred milliseconds."
**Correct idea:** Eventual consistency only promises that *if writes stop*, replicas **eventually** converge. Under heavy load or a network split, convergence might take minutes or hours unless explicitly monitored and bounded.

### Mistake 2: "R + W > N guarantees strict linearizability by itself"
**Wrong idea:** "As long as I configure `N=3, W=2, R=2` in Cassandra, linearizability is guaranteed automatically."
**Correct idea:** Quorum overlap guarantees you reach at least one node that received the write, *provided* no sloppy quorum or clock-skew bug occurs and you resolve conflicts across versions (or read-repair before returning). Without consensus coordination, `R + W > N` can still hit edge-case stale reads during concurrent failures.

### Mistake 3: "Using strong consistency for every endpoint is safer"
**Wrong idea:** "Let's force strong consistency everywhere so we never worry about bugs."
**Correct idea:** Routing all reads globally to one primary or synchronous quorum crushes read throughput, increases tail latency (`100+ ms` cross-region), and lets minor network hiccups fail harmless features like viewing a product description.

## Interview tip

If asked: **"How consistent should your system be?"**

Never answer *"It should be consistent"* or *"Make it eventually consistent."* Give a crisp, feature-by-feature breakdown:
> Different features need different consistency models. For **seat reservations or wallet transfers**, I require **strong consistency** so two users never claim the same resource. For **editing a user profile or placing an order**, **read-your-writes** plus **monotonic reads** ensure the author sees their change immediately by pinning their reads to the primary briefly while everyone else reads replicas. For **like counts or search views**, **eventual consistency** keeps latency low and uptime high.

Follow-up question to expect:
- *"If you set `N=3`, how do you get overlap between reads and writes while tolerating 1 node failure?"* Answer `W=2, R=2` because `2 + 2 > 3` and either operation succeeds even when 1 of 3 nodes is down.

## Key takeaways

1. A **consistency model** defines the exact visibility promise a storage system makes between writers and readers.
2. **Strong consistency** guarantees every read sees the latest write, trading away speed and partition uptime.
3. **Eventual consistency** guarantees replicas converge if writes stop, with zero guaranteed convergence timer.
4. **Read-your-writes** guarantees users immediately see their own changes (commonly solved in Spring Boot by temporarily routing that user's reads to Primary).
5. **Monotonic reads** ensure a reader's view never rolls backward in time when switching between replicas.
6. **Causal consistency** preserves cause-and-effect order so replies never appear before the posts they answer.
7. In quorum replication (`N` total copies, `W` write acks, `R` read responses), setting **`W + R > N`** forces read and write node sets to overlap.
8. Choosing the right consistency model **per feature** gives both correctness where money/inventory are at stake and speed everywhere else.

## Quick check

### What is read-your-writes consistency?
A guarantee that after a user updates data, that same user always sees their own latest write on subsequent reads—even before other users' replicas catch up.

### What is monotonic reads consistency?
A guarantee that once a user observes a newer version of data, subsequent reads by that user never return an older version (data never appears to go backward in time).

### With `N=3, W=2, R=2`, do reads and writes overlap?
Yes. Because `W + R = 4` and `4 > 3`, any 2 nodes queried on read must share at least 1 node with the 2 nodes updated on write.

### Does eventual consistency guarantee data syncs within 5 seconds?
No. Eventual consistency only promises convergence if writes pause; it has no built-in time SLA under heavy traffic or network faults.

### How can Spring Boot guarantee read-your-writes while still using read replicas?
Store a short-lived flag (such as 5 seconds in Redis) when a user writes, and route only that user's own reads to the Primary database until the flag expires.

### What problem does causal consistency prevent in chat apps?
It prevents a reader from seeing a reply message before seeing the original parent message that caused the reply.

## Next

Next: **Delivery Guarantees and Idempotent Consumers** — we know how data replicas behave when storing state, yet messages travel between services over networks that drop packets and crash workers mid-step. What happens when an event arrives zero times or twice, and how do we make consumers safe to retry?
