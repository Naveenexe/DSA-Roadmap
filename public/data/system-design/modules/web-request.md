## What and why
When a user opens `https://myapp.com/users/1`, many parts work together before anything appears. Every later topic (load balancers, caches, queues) sits somewhere on this path.

## How it works
1. **DNS lookup.** The browser turns `myapp.com` into an IP address. The answer is usually cached, so not every request pays for this.
2. **TCP connection.** Browser and server open a connection with a three-step handshake.
3. **TLS handshake.** For HTTPS, they agree on encryption keys and the browser verifies the server certificate. (HTTP/3 uses QUIC, which combines connection and encryption setup.)
4. **HTTP request.** The browser sends `GET /users/1`. Open connections are reused for later requests.
5. **Server side.** In production a load balancer usually receives the request first, then forwards it to an application server.
6. **Response.** The result travels back as a status code, headers and usually JSON.

```mermaid
sequenceDiagram
    participant B as Browser
    participant D as DNS
    participant S as Spring Boot
    participant M as MySQL
    B->>D: IP of myapp.com?
    D-->>B: IP address
    B->>S: TCP and TLS handshake
    B->>S: GET /users/1
    S->>M: SELECT user with id 1
    M-->>S: Row
    S-->>B: 200 OK with JSON
```

## Spring Boot connection
Embedded Tomcat accepts the request and the `DispatcherServlet` routes it to your controller. Jackson turns the returned object into JSON.

```mermaid
flowchart LR
    T[Tomcat] --> DS[DispatcherServlet] --> C[Controller] --> Sv[Service] --> R[Repository] --> H[Hibernate] --> DB[(MySQL)]
```

## Real-world example
Opening a profile page on a social app typically triggers several such requests: profile data, post list and images. Images are normally served from a CDN, not the application server.

## Trade-offs
One server with one database is cheap and easy to debug. The cost: either one failing takes the whole app down, and capacity is limited to what one machine can do.

## Confusion trap
The journey is not just "Controller to database". DNS, network time, TLS, thread availability and JSON conversion all add time.

## Interview tip
When asked what happens after typing a URL, walk the path in order and then say which parts you would cache or scale.

## Quick check
### Why do we need DNS?
People remember names, but networks route using IP addresses. DNS maps one to the other.
### What does Tomcat do in a Spring Boot app?
It is the embedded web server that accepts HTTP connections and passes requests to the DispatcherServlet.
### Which library converts Java objects to JSON by default?
Jackson.
