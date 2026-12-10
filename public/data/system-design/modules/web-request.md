## What and why

When a user types `https://myapp.com/users/1` in a browser and presses Enter, user data appears on their screen a fraction of a second later.

Most beginners picture a short straight line:

Browser -> Spring Boot -> MySQL.

In reality, many systems work together before your `@RestController` method even begins running. If you only understand the controller-to-database part, production problems outside Java code feel unpredictable. When HTTPS fails, DNS stalls, or a database slows down under traffic, you would not know where to look.

This first lesson traces one web request from keystroke to screen. Every other topic in System Design—Load Balancers, Caching, CDNs, Replication, Sharding, Message Queues, and Microservices—sits at a specific stop along this path.

## The complete journey from URL to screen

When a user asks for `/users/1`, the request travels across two main halves:

1. **Across the internet** (URL parsing, DNS lookup, TCP connection, TLS handshake, HTTP request).
2. **Inside your backend** (Embedded Tomcat, `DispatcherServlet`, Controller, Service, Repository, Hibernate, MySQL, Jackson JSON, HTTP response).

Here is the end-to-end architecture for a single-server app:

```mermaid
flowchart TD
    U["User Browser"] --> DNS["DNS Resolver"]
    U --> T["Embedded Tomcat (Port 8080/443)"]
    T --> DS["DispatcherServlet"]
    DS --> C["UserController (@RestController)"]
    C --> S["UserService (@Service)"]
    S --> R["UserRepository (JPA)"]
    R --> H["Hibernate (SQL)"]
    H --> DB[("MySQL Database")]
```

Notice what happens here. First, the browser contacts a DNS resolver to learn your server's IP address. Next, it sends the HTTP request to Embedded Tomcat inside your Spring Boot JAR. From Tomcat, the request moves layer by layer down to MySQL and back up as JSON.

What breaks if any link fails? If DNS fails, the browser cannot locate your server. If Tomcat fills its worker threads, requests queue up. If MySQL locks up on slow queries, Tomcat threads stall waiting for rows, and users see timeouts.

## URL parsing and DNS lookup

When the user enters `https://myapp.com/users/1`, the browser splits the URL into parts:

- **Scheme:** `https` (use encrypted HTTP)
- **Domain name:** `myapp.com` (which computer to talk to)
- **Path:** `/users/1` (which resource we want from that computer)

Here is the problem: computers on the internet do not route packets using human words like `myapp.com`. Routers only understand numeric **IP addresses** such as `15.197.225.128`.

Imagine calling your friend Rahul. You know the name "Rahul", while your phone network needs his phone number. Your contacts list converts "Rahul" into a number. **DNS (Domain Name System)** is the internet's phone book: it maps `myapp.com` to `15.197.225.128`.

### How DNS caches prevent repeated lookups

If the browser queried global DNS servers from scratch on every click, every API call would pay tens of milliseconds before connecting. Instead, **DNS results are cached** with a **TTL (Time To Live)**, such as 60 or 300 seconds:

1. **Browser cache:** Chrome or Safari checks its memory cache first (`< 1 ms`).
2. **OS cache:** Your computer checks its local DNS cache next.
3. **Router and ISP resolver:** On a miss, it asks your router or ISP recursive resolver (or `8.8.8.8` / `1.1.1.1`), which usually has `myapp.com` cached from earlier users.
4. **Authoritative lookup (full miss only):** The resolver asks Root (`.`), `.com` TLD, and `myapp.com`'s authoritative server for `15.197.225.128`, then caches the answer.

## Opening the TCP connection and TLS handshake

Knowing the server's IP address (`15.197.225.128`) is like knowing a building's street address. You still have to knock on the door and agree on how to talk securely.

Sending raw packets across the internet is unreliable: packets can arrive out of order, get duplicated, or get dropped on congested routers. **TCP (Transmission Control Protocol)** solves this by creating a reliable connection that checks delivery, preserves order, and resends lost packets.

And because the URL uses `https://`, passwords, JWT tokens, and user data must be encrypted so Wi-Fi routers and internet providers cannot read or alter them. **TLS (Transport Layer Security)** creates that encrypted tunnel.

Here is the step-by-step sequence before the first byte of `/users/1` is read by Spring Boot:

```mermaid
sequenceDiagram
    participant B as "Browser"
    participant D as "DNS Cache / Server"
    participant S as "Spring Boot (Tomcat)"
    participant M as "MySQL"
    B->>D: "1. Lookup IP for myapp.com"
    D-->>B: "2. 15.197.225.128 (cached)"
    B->>S: "3. TCP SYN / SYN-ACK / ACK"
    B->>S: "4. TLS Handshake (verify cert + keys)"
    B->>S: "5. GET /users/1 (HTTP)"
    S->>M: "6. SELECT * FROM users WHERE id = 1"
    M-->>S: "7. Row (id=1, name=John)"
    S-->>B: "8. 200 OK + JSON"
```

Let's walk through steps 3 and 4 with numbers:

1. **TCP three-way handshake:** Browser sends `SYN` ("Can we talk?"). Server replies `SYN-ACK` ("Yes, I hear you; can you hear me?"). Browser replies `ACK` ("Yes, let's start"). This takes **1 network round trip** (for example, 30 ms if the server is in a nearby region).
2. **TLS handshake:** Browser verifies the server's SSL/TLS certificate (proving this really is `myapp.com` and not an attacker) and both sides agree on a shared encryption key. In TLS 1.3 this takes **1 round trip** (another ~30 ms). *(Note: HTTP/3 uses **QUIC** over UDP, combining connection and TLS setup into fewer round trips, though TCP + TLS 1.3 remains common.)*
3. **Connection reuse (HTTP Keep-Alive):** Opening TCP + TLS costs ~60 ms on the first request. What breaks if we closed the connection after one image or API call? Every single request would pay that 60 ms tax again. So browsers and servers keep the connection open and reuse it for dozens of later requests.

## Inside your Spring Boot application

Once decrypted, the raw HTTP request reaches your server:

```http
GET /users/1 HTTP/1.1
Host: myapp.com
Accept: application/json
```

In production, a **Reverse Proxy** (such as Nginx) or **Load Balancer** often terminates HTTPS first and forwards plain HTTP over a fast internal network to your Spring Boot app on port `8080`. Let's assume for now the request hits your single Spring Boot instance directly.

Let's trace steps 5 through 8 inside the JVM:

1. **Embedded Tomcat accepts the socket:** When you run `@SpringBootApplication`, Spring starts an embedded **Tomcat** web server inside your process. Tomcat pulls an idle thread from its worker thread pool (default max `200` threads) and parses the HTTP text. What breaks if 500 slow requests arrive at once? All 200 threads become busy, new requests wait in Tomcat's accept queue, and users experience stalled loading or timeouts.
2. **Filter chain and `DispatcherServlet`:** Spring Security filters (if configured) check authentication/headers first. Next, `DispatcherServlet`—Spring MVC's front controller—looks up `@GetMapping("/users/{id}")` and maps `1` into `Long id`.
3. **Controller calls Service:** Your controller delegates business rules (authorization checks, calculations, orchestration) to a `@Service` bean rather than mixing SQL logic into HTTP handling.
4. **Repository and Hibernate query MySQL:** Your `@Service` calls `userRepository.findById(1L)`. **Hibernate** (the JPA implementation) translates that Java call into SQL, borrows a database connection from **HikariCP** (Spring Boot's connection pool, default `10` connections), and sends the query over TCP to MySQL:

```sql
SELECT u.id, u.name, u.email
FROM users u
WHERE u.id = 1;
```

5. **MySQL reads and returns the row:** MySQL checks its memory cache (the **InnoDB Buffer Pool**). If the row is already in memory, lookup takes under 1 millisecond; if it has to read from SSD without an index, it can take tens or hundreds of milliseconds. MySQL sends the row back to HikariCP/Hibernate, which builds a `User` Java object.
6. **Jackson converts Java to JSON:** Returning a DTO from `@RestController` triggers **Jackson**, which serializes the Java object into JSON text:

```json
{
  "id": 1,
  "name": "John"
}
```

7. **HTTP Response travels back:** Tomcat wraps the JSON body in an HTTP `200 OK` response with `Content-Type: application/json`, encrypts it over the open TLS socket, and sends packets back to the browser, which updates the screen.

```mermaid
flowchart TD
    R["HTTP GET /users/1"] --> F["Security Filters"]
    F --> DS["DispatcherServlet"]
    DS --> CTRL["Controller (validates input)"]
    CTRL --> SVC["Service (business rules)"]
    SVC --> POOL["HikariCP Pool (10 conns)"]
    POOL --> DB[("MySQL InnoDB")]
    DB --> JSON["Jackson Object -> JSON"]
    JSON --> RES["200 OK Response"]
```

Suppose the whole trip takes **220 ms** (an illustrative breakdown): 0–20 ms DNS, 60 ms TCP+TLS on first visit, 15 ms Spring Boot + Jackson, and 125 ms MySQL + internal network. The biggest share sits in **database and network hops**, not Java `if` statements.

## Spring Boot connection

Here is the minimal Spring Boot 3 REST endpoint participating in steps 5 through 7 of the diagram above:

```java
@RestController
@RequestMapping("/users")
public class UserController {

    private final UserService userService;

    public UserController(UserService userService) {
        this.userService = userService;
    }

    @GetMapping("/{id}")
    public ResponseEntity<UserDto> getUser(@PathVariable Long id) {
        UserDto user = userService.findUserDto(id);
        return ResponseEntity.ok(user);
    }
}
```

Line-by-line explanation:

- `@RestController`: Marks this class to serialize return objects to JSON via Jackson instead of HTML views.
- `@RequestMapping("/users")` + `@GetMapping("/{id}")`: Routes `GET /users/1` from `DispatcherServlet` to `getUser`.
- `@PathVariable Long id`: Extracts `"1"` from the path as `1L`.
- `userService.findUserDto(id)`: Runs business logic, reads MySQL via `UserRepository` (inside `@Transactional(readOnly = true)`), and returns a safe `UserDto`.
- `ResponseEntity.ok(user)`: Returns HTTP `200 OK` with the JSON body.

In `application.properties`, Tomcat and HikariCP defaults come pre-configured by `spring-boot-starter-web` and `spring-boot-starter-data-jpa`:

```properties
server.port=8080
server.tomcat.threads.max=200
spring.datasource.hikari.maximum-pool-size=10
```

## Real-world example

Imagine opening someone's profile page on a social media app like Instagram (illustrative flow). A single tap triggers **several** parallel web requests following this exact lifecycle:

1. **DNS + TCP + TLS** connects to the API domain (reused across all API calls via Keep-Alive).
2. **`GET /users/rahul`** returns profile JSON (bio, follower count, handle) from application servers + cache/database.
3. **`GET /users/rahul/posts?limit=12`** fetches the latest post metadata.
4. **Profile avatar & photos** do **not** hit the Spring Boot controller at all—they travel via a **Content Delivery Network (CDN)** edge server close to the user so Spring Boot threads are not wasted streaming large image bytes.

## Trade-offs

Right now, our system architecture is a **single Spring Boot server + one MySQL database**:

- **Advantages:** Fast to build in one repository, zero distributed-system debugging, cheap hosting (one small cloud instance + one DB), and transactions are local ACID transactions inside one MySQL server.
- **Disadvantages:** Single point of failure (if the server restarts or crashes, 100% of users see downtime), Tomcat thread pool saturates under spikes, and MySQL becomes overwhelmed when thousands of requests query the database every second.
- **Alternative (where we are heading):** Multiple stateless Spring Boot instances behind a **Load Balancer**, a **Redis Cache** in front of **MySQL Read Replicas**, and a **CDN** for static assets.
- **When to choose this:** Choose a single well-indexed Spring Boot + MySQL setup for MVPs, internal tools, and early products serving tens to a few hundred concurrent users—do not add five moving parts before traffic justifies them.

## Confusion trap

### Mistake 1: "A web request is just Controller -> Database."
- **Wrong idea:** Only Java code and SQL queries take time or cause errors.
- **Correct idea:** DNS failure, TLS certificate expiry, cross-continent network round trips, Tomcat thread exhaustion, HikariCP connection pool waits, and slow Jackson serialization of huge nested entities all happen outside your SQL query.

### Mistake 2: "Every HTTP request opens a brand-new DNS lookup and TCP handshake."
- **Wrong idea:** Every API call pays DNS + TCP + TLS latency from zero.
- **Correct idea:** Browsers, OS resolvers, and ISPs cache DNS records up to their TTL, and HTTP Keep-Alive reuses open TCP/TLS connections across many requests.

### Mistake 3: "More Tomcat threads always means faster responses."
- **Wrong idea:** Raising `server.tomcat.threads.max` from `200` to `2000` makes a slow endpoint 10x faster.
- **Correct idea:** If HikariCP only holds `10` MySQL connections, 2,000 Tomcat threads simply pile up waiting in memory for those 10 database connections, increasing memory use and context switching.

## Interview tip

**Interviewer question:** *"A user types `myapp.com/users/1` in their browser and hits Enter. What happens?"*

**Strong beginner-to-mid answer structure:**
Walk the path in strict chronological order, then name where you would look to scale:
1. Browser checks **DNS cache** (browser -> OS -> recursive resolver) to turn `myapp.com` into an IP address.
2. Browser opens a **TCP connection** (3-way handshake) and performs a **TLS handshake** for HTTPS.
3. Browser sends `GET /users/1`; in production it reaches a **Load Balancer / Reverse Proxy**, then an application server (**Tomcat** + `DispatcherServlet`).
4. Application checks auth/business logic, fetches data from **cache or database** (via connection pool), serializes to **JSON**, and sends `200 OK` back over the reused connection.

**Common follow-up questions interviewers ask right after:**
- *"What happens when 10,000 users click that URL at the exact same second?"* (Leads to Load Balancers, Thread Pools, Caching)
- *"How do you find out which step in that journey is making `/users/1` slow?"* (Leads directly to our next module: Latency & Bottlenecks)

## Key takeaways

1. Computers connect via numeric IP addresses, so **DNS** acts as the phone book mapping domain names like `myapp.com` to IP addresses.
2. **DNS caching** at the browser, OS, and ISP levels prevents slow global lookups on most requests.
3. **TCP** establishes reliable, ordered byte delivery via a 3-way handshake, and **TLS** encrypts traffic so attackers cannot eavesdrop.
4. **HTTP Keep-Alive** reuses open TCP/TLS connections across multiple API calls instead of paying the handshake cost repeatedly.
5. Inside Spring Boot, **Embedded Tomcat** hands requests to **`DispatcherServlet`**, which routes to `@RestController` -> `@Service` -> `@Repository` -> **Hibernate** -> **MySQL**.
6. **HikariCP** manages a small reusable pool of MySQL connections (default `10`), while **Jackson** converts returned Java DTOs into JSON.
7. Network hops and database disk/query work usually consume far more time than Java method execution.
8. Every future System Design tool—caches, load balancers, queues, CDNs—improves a specific step along this journey.

## Quick check

### Why do we need DNS for `myapp.com`?
Network routers route packets by numeric IP address (`15.197.225.128`), not domain names. DNS maps domain names to IP addresses and caches results locally for a TTL duration.

### Why run TCP and TLS handshakes before HTTP?
TCP's three-way handshake ensures reliable, ordered packet delivery, and TLS verifies the server's certificate and sets encryption keys before headers or tokens cross the network.

### What breaks without HTTP Keep-Alive?
Every request would open a fresh TCP + TLS connection from scratch, repeating handshake network round trips and CPU cryptography.

### What does Embedded Tomcat do in Spring Boot?
Tomcat listens on port `8080`, manages worker threads (`200` max by default), parses incoming HTTP bytes, and forwards requests to `DispatcherServlet`.

### What turns a Java object into JSON in the response?
Your `@RestController` returns a DTO, and **Jackson** serializes it into JSON wrapped in an HTTP `200 OK` response.

### Why does raising Tomcat threads alone not fix a slow database?
With HikariCP defaulting to `10` connections, extra Tomcat threads simply wait in RAM for a free database connection without raising MySQL throughput.

## Next

**Module 2: Latency and Bottlenecks** — Now that you know every step a web request takes from browser to MySQL, let's measure where the milliseconds actually go, why averages lie, and how to find the real bottleneck before guessing a fix.
