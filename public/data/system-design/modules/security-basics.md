## What and why

In our previous lessons across Stage 4, we guarded our microservices with timeouts, circuit breakers, structured logging, Prometheus monitoring, and distributed tracing. Now look at the harsh reality of running an app on the public internet: **attackers probe every public endpoint within minutes of launch.**

They try three common attacks right away:
1. Hammering `POST /login` `5,000 times/sec` with leaked passwords (**credential stuffing**).
2. Logging in cleanly as `User 5`, then changing the URL from `GET /orders/50` to `GET /orders/60` to read another shopper's home address (**Broken Object Level Authorization / IDOR**).
3. Stealing a database backup and cracking fast `MD5`/`SHA-256` password hashes on a GPU in minutes.

What breaks if we only add login checks hastily? Attackers steal accounts, leak customer data across users, and bring down databases with brute-force floods. **Security at Scale** relies on **Defense in Depth**: stacking HTTPS, edge rate limiting, strong password hashing, short-lived tokens, strict input validation, and **per-object authorization checks** so no single gap exposes your data.

## Authentication vs Authorization (and the IDOR trap)

Every API security review begins with two distinct questions:

- **Authentication (AuthN — *"Who are you?"*):** Verifying identity via password + MFA, an OAuth/OIDC token, or a passkey. Failing AuthN returns **`401 Unauthorized`**.
- **Authorization (AuthZ — *"Are you allowed to touch THIS resource?"*):** Verifying roles (`ADMIN` vs `USER`) **AND object ownership** (`does order #60 actually belong to user #5?`). Failing AuthZ returns **`403 Forbidden`**.

Look closely at the **#1 real-world API vulnerability (OWASP API1 — BOLA / IDOR)**:

```mermaid
flowchart TD
    Req["User 5 calls GET /orders/60 with valid JWT"] --> AuthN{"1. Is JWT signature valid?"}
    AuthN -->|"Yes: userId = 5"| Fetch["2. Fetch Order #60 (ownerId = 6)"]
    Fetch --> AuthZ{"3. Does ownerId == 5?"}
    AuthZ -->|"No! (5 != 6)"| Deny["403 Forbidden (IDOR blocked!)"]
    AuthZ -->|"Yes"| Allow["200 OK Order JSON"]
```

Notice what failed when teams skip Step 3: `API Gateway` already validated User 5's JWT (`AuthN` passed!), so a naive controller calling `orderRepository.findById(60)` hands User 6's private order straight to User 5! **Always verify ownership in every single endpoint (`findByIdAndUserId(orderId, currentUserId)`).**

## Password hashing, HTTPS, and Least Privilege

Four baseline safeguards protect data both in transit and at rest:

1. **Always enforce HTTPS (`TLS 1.2+` / `TLS 1.3`):** Encrypt all browser-to-gateway traffic (and ideally **mTLS** between internal sensitive services) so public Wi-Fi eavesdroppers cannot read passwords or Bearer tokens. Redirect HTTP `80` to HTTPS `443` and enable **HSTS**.
2. **Hash passwords SLOWLY with salted bcrypt or Argon2id:** Never store plaintext passwords, and never use fast cryptographic hashes like `SHA-256` or `MD5`! A modern GPU computes **billions** of `SHA-256` hashes per second—if your database leaks, weak passwords crack instantly. Algorithms like **Argon2id** and **bcrypt** include a unique random **salt** (blocking rainbow tables) and deliberately burn CPU/memory work factors (`50–150 ms` per check), making brute-forcing leaked hashes brutally expensive!
3. **Principle of Least Privilege:** Never connect `Catalog Service` (which only reads products) to MySQL as the `root` superuser able to `DROP TABLE payments`! Give each microservice its own minimal DB credentials and narrow cloud IAM permissions (`S3 GetObject` on `avatars/*`, not `s3:*` across all buckets).
4. **Prevent SQL Injection:** Always use parameterized JPA/JDBC queries (`WHERE id = ?1`), never string concatenation (`"WHERE id = " + userInput`), and enforce strict length/type checks with Bean Validation (`@Valid`, `@NotBlank`, `@Max`).

## Stateless JWTs vs Stateful Sessions (and revocation)

How do microservices remember that User `5` logged in across `10` servers without asking for a password on every click? Compare the two main approaches:

- **Stateful Opaque Session (Redis):** On login, store `session_id = "rnd_91f2" -> {userId: 5, role: USER}` in Redis and return an **`HttpOnly`, `Secure`, `SameSite=Lax` cookie**. Every API call checks Redis (`0.5 ms`). *Huge benefit:* clicking **"Log out everywhere"** deletes that key in Redis and revokes access **immediately**!
- **Stateless Signed JWT:** Server signs a JSON payload `{sub: "5", role: "USER", exp: ...}` with a private key (`RS256`/`ES256`). Any microservice verifies the signature locally using the public key with **zero Redis/DB lookup**! *Catch:* once handed out, a stateless JWT stays valid until `exp` expires—if a user's laptop is stolen or account is banned at minute `1`, a `24-hour` JWT keeps working for `23 hours and 59 minutes`!

```mermaid
sequenceDiagram
    participant C as Client App
    participant Auth as Auth Service
    participant API as Gateway / Order API
    C->>Auth: POST /login (email + password)
    Auth-->>C: Short Access JWT (10 min) + Refresh Token (stored in DB/Redis)
    C->>API: GET /orders (Bearer Access JWT)
    Note over API: Verify JWT signature & expiry locally (0 DB hops!)
    API-->>C: 200 OK
    Note over C,Auth: After 10 min, client exchanges Refresh Token (checked in DB for revocation!)
```

How do production architectures get fast stateless JWT validation **AND** safe revocation?
1. Keep **Access JWTs short-lived (`5 to 15 minutes`)**.
2. Pair them with an opaque **Refresh Token** stored server-side in Redis/MySQL (rotated on use!). When a user logs out or resets their password, you revoke the Refresh Token instantly so attackers cannot mint new Access Tokens past the next few minutes!

## Edge protection and rate limiting

Look at the whole multi-layer path from client to database:

```mermaid
flowchart TD
    C["Client"] -->|"HTTPS / TLS 1.3"| GW["API Gateway (Rate Limit /login & WAF)"]
    GW -->|"Valid JWT / Session"| Svc["Microservice (AuthZ Ownership + @Valid)"]
    Svc -->|"Parameterized SQL + Least Privilege"| DB[("Encrypted DB & Secret Manager")]
```

Notice how **each layer defends a different threat**:
- **Edge WAF & Gateway Rate Limiting:** Blocks DDoS bursts and caps `POST /login` at e.g. `5 attempts per IP/account per minute` before password hashing burns all your CPU (`remember bcrypt takes ~100 ms per attempt!`).
- **Gateway Token Verification:** Rejects forged or expired JWTs before requests reach business pods.
- **Microservice `@Valid` + AuthZ Ownership:** Sanitizes inputs and checks `order.ownerId == currentUserId` before returning a single row.
- **Database & Secrets:** Uses TLS connections, parameterized queries, and KMS/Vault-managed credentials (never hardcoded in Git or printed in logs!).

## Spring Boot connection

In Spring Boot 3.x, **Spring Security 6+** (`spring-boot-starter-security` and `spring-boot-starter-oauth2-resource-server`) handles password hashing, stateless JWT validation, and method-level authorization cleanly.

First, password encoder bean (using **`BCryptPasswordEncoder`**—or `Argon2PasswordEncoder` for modern memory-hard protection):

```java
@Configuration
@EnableWebSecurity
@EnableMethodSecurity
public class SecurityConfig {

    @Bean
    public SecurityFilterChain securityFilterChain(HttpSecurity http) throws Exception {
        return http
            // Stateless Bearer JWT APIs disable cookie CSRF (re-enable if using browser cookies!).
            .csrf(csrf -> csrf.disable())
            .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
            .authorizeHttpRequests(auth -> auth
                .requestMatchers("/auth/login", "/actuator/health").permitAll()
                .anyRequest().authenticated()
            )
            .oauth2ResourceServer(oauth -> oauth.jwt(Customizer.withDefaults()))
            .build();
    }

    @Bean
    public PasswordEncoder passwordEncoder() {
        // Strength 12 tunes bcrypt work factor (~100-250ms per hash depending on CPU).
        return new BCryptPasswordEncoder(12);
    }
}
```

Second, stopping **IDOR / BOLA** cleanly inside the service/repository layer:

```java
@Service
public class SecureOrderService {

    private final OrderRepository orderRepo;

    public SecureOrderService(OrderRepository orderRepo) {
        this.orderRepo = orderRepo;
    }

    public OrderDto getMyOrder(long orderId, Jwt principal) {
        long currentUserId = Long.parseLong(principal.getSubject());
        // Query enforces BOTH orderId AND ownerId in SQL—impossible to leak User 6's order!
        return orderRepo.findByIdAndUserId(orderId, currentUserId)
            .map(OrderDto::from)
            .orElseThrow(() -> new AccessDeniedException("Order not found or forbidden"));
    }
}
```

Line by line:
- `SessionCreationPolicy.STATELESS` prevents Spring from allocating unused HTTP sessions per JWT call.
- `.oauth2ResourceServer(oauth -> oauth.jwt(...))` verifies JWT signatures using configured public keys (JWKS URI) and populates `Jwt` principal automatically.
- **Critical warning on CSRF:** Notice `csrf.disable()` above is ONLY safe for pure `Authorization: Bearer` header APIs! If your frontend uses **cookies** (including stateful sessions or refresh tokens stored in `HttpOnly` cookies), keep CSRF protection enabled!
- `orderRepo.findByIdAndUserId(orderId, currentUserId)` binds the authenticated `sub` claim directly into the SQL `WHERE` clause so User `5` can **never** inspect User `6`'s order.

## Real-world example

- **"Sign in with Google / GitHub" (OpenID Connect over OAuth 2.0):** When you click *Continue with Google*, your app delegates password storage and MFA completely to Google's hardened login servers via **OAuth 2.0 + OpenID Connect (OIDC)**. Google hands your backend a short-lived signed ID/authorization token proving `sub` and `email` without your app ever touching the user's Google password!
- **Illustrative payment/checkout defense:** A storefront places `5 req/min` rate limits on `/auth/login` and `/auth/otp` at the API Gateway, validates `10-minute` signed JWTs across services, rotates `HttpOnly` refresh tokens in Redis, connects each microservice using read/write-scoped MySQL accounts, and checks `userId` ownership on every order, invoice, and saved address endpoint.

## Trade-offs

| Auth Choice | Advantages | Disadvantages | When to choose |
| :--- | :--- | :--- | :--- |
| **Opaque Session Cookie + Redis** | Instant logout/ban revocation; keeps token internals hidden from JS (`HttpOnly`); tiny session ID cookie | Every request hits Redis (`+0.5 ms`); requires CSRF defense on browser state changes | Traditional web apps, security-sensitive banking dashboards needing instant session kill |
| **Short Access JWT (`10m`) + Refresh Token** | Zero Redis hit during normal API verification; great for mobile + multi-service APIs | Compromised access token stays valid up to `10m` unless using deny-list; refresh endpoint needs secure storage | Microservices, mobile apps, third-party API resource servers |

## Confusion trap

### Mistake 1: Thinking a signed JWT is encrypted and secret
**Wrong idea:** "JWTs are signed with RSA256, so putting `userSsn` or an internal DB secret inside the JWT payload hides it from users."
**Correct idea:** Standard **JWS** signed JWTs are just **Base64Url-encoded JSON**! Anyone holding the token can decode header and payload in one second with zero key! Signing guarantees nobody *tampered* with it—**never** put passwords, secrets, or sensitive PII inside JWT claims.

### Mistake 2: Skipping ownership checks because "the user is already logged in"
**Wrong idea:** "`@PreAuthorize("isAuthenticated()")` on `GET /invoices/{id}` secures the endpoint."
**Correct idea:** `isAuthenticated()` only checks *AuthN* ("is this caller logged in?"), allowing logged-in Hacker Bob to download Alice's invoices (`IDOR` / `BOLA`). Always verify **AuthZ ownership** (`invoice.ownerId == currentUserId`).

### Mistake 3: Hashing passwords with `SHA-256` or forgetting rate limits on `/login`
**Wrong idea:** "`SHA-256` with a salt is cryptographically secure for user passwords!"
**Correct idea:** `SHA-256` is designed to be **ultra-fast** (great for file checksums, awful for passwords—attackers crack billions per second on GPUs). Always use intentionally slow, salted **`Argon2id` or `bcrypt`**, and **rate limit `/login`** so attackers cannot flood bcrypt verification and starve your CPUs!

## Interview tip

If asked: **"How do you secure this architecture end-to-end?"** — **or even better, bring up security proactively before the interviewer asks!**

Present **Defense in Depth** in 4 clear layers:
> I apply **Defense in Depth** across every layer: First, enforce **HTTPS/TLS 1.3** externally and **rate-limit auth endpoints** (`/login`, `/otp`) at the API Gateway. Second, store passwords with slow salted **`bcrypt` or `Argon2id`**, never `SHA-256`, and use **short-lived JWT access tokens (`10m`) + revocable refresh tokens** (or Redis-backed `HttpOnly` sessions when instant logout matters), remembering JWT payloads are Base64-readable so zero secrets live inside claims. Third, prevent **IDOR** by enforcing per-object ownership (`WHERE id = ? AND user_id = ?`) inside every service alongside `@Valid` input validation. Fourth, lock databases behind **least-privilege credentials**, parameterized SQL, Secret Managers, and PII-scrubbed logs.

Follow-up question to expect:
- *"A user changes their password or gets hacked—how do you kick out their active JWT right away?"* Mention keeping access JWTs short (`5–10m`), revoking the server-side refresh token immediately, or checking a tiny Redis `jti` / `revokedBefore` cache for high-sensitivity endpoints!

## Key takeaways

1. **Authentication (AuthN)** proves *who you are* (`401`); **Authorization (AuthZ)** checks *what you can access* (`403`).
2. Always check **object-level ownership** (`findByIdAndUserId`) inside services to block **IDOR / BOLA** bugs—login alone is never enough.
3. Enforce **HTTPS / TLS** everywhere, parameterize SQL queries against injection, and follow **Least Privilege** for DB and cloud IAM roles.
4. Hash passwords with slow, salted **Argon2id** or **bcrypt**—never fast `MD5` or `SHA-256`—and **rate-limit `/login`** so bcrypt hashing does not turn into a CPU DoS vector.
5. Signed **JWTs** are integrity-checked, **not encrypted**—anyone can read Base64 claims, so never store secrets inside a JWT.
6. Pair **short-lived Access JWTs (`5–15 min`)** with server-stored **Refresh Tokens** (or use **Redis opaque sessions**) so compromised accounts can be revoked cleanly.
7. Spring Boot uses `SecurityFilterChain`, `BCryptPasswordEncoder`, `oauth2ResourceServer().jwt()`, and ownership-scoped repository queries.

## Quick check

### Authentication or authorisation: "Can User 5 delete Order 6?"
**Authorisation** (specifically object-level authorization / ownership check, returning `403 Forbidden` if denied).

### Why must passwords be hashed slowly with bcrypt or Argon2id instead of SHA-256?
`SHA-256` runs billions of times per second on GPUs, letting attackers crack stolen password tables rapidly; slow memory/CPU-hard salted hashes (`Argon2id` / `bcrypt`) make brute-force guessing massively expensive.

### Why is putting an internal secret or password inside a signed JWT dangerous?
A signed JWT (`JWS`) is only Base64Url-encoded JSON plus a tamper-proof signature—**not encrypted**—so anyone holding the token can decode and read every claim immediately.

### How can an application revoke a user's stateless JWT access on password reset or theft?
Keep access JWTs short-lived (`5–15 minutes`), store refresh tokens in Redis/DB and delete them immediately on reset/logout, or maintain a compact Redis `revokedBefore` timestamp / `jti` denylist for ultra-sensitive endpoints.

### What is IDOR (Broken Object Level Authorization), and how do you stop it?
IDOR happens when an authenticated user accesses another user's data just by guessing an ID in `/orders/60`. Stop it by validating resource ownership in the service/SQL query (`WHERE id = :orderId AND user_id = :currentUserId`).

### Why should `POST /login` always have tight rate limiting at the API Gateway?
Rate limiting blocks brute-force password guessing *and* stops attackers from flooding your auth server with expensive `100 ms` bcrypt hash computations.

## Next

Next: **URL Shortener** — Stage 4 Reliability and Security is complete! We now enter **Stage 5: Case Studies**, where we combine every tool we have built—estimates, APIs, unique IDs, caches, shards, rate limiters, monitoring, and security—to design real systems from end to end, starting with a **URL Shortener** (`tinyurl` / `bit.ly` scale).
