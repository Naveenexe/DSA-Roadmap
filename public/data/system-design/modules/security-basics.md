## What and why
More users and services mean more ways to be attacked.

## How it works
- **Authentication** proves identity; **authorisation** checks permission.
- Passwords are hashed with a slow, salted algorithm such as bcrypt or Argon2.
- Use HTTPS, short-lived tokens, least privilege and input validation.
- Check ownership on every object, so user 5 cannot read user 6's order.
- Rate limit login attempts.

```mermaid
flowchart LR
    C[Client] -->|HTTPS| G[Gateway: rate limit]
    G --> A[Verify token]
    A --> Z[Check permission and ownership]
    Z --> D[(Data)]
```

## Spring Boot connection
Spring Security with a resource server validates JWTs; `BCryptPasswordEncoder` hashes passwords.

## Real-world example
"Sign in with Google" uses OpenID Connect, built on OAuth 2.0.

## Trade-offs
Stateless JWTs scale easily but are hard to revoke before expiry.

## Confusion trap
A signed JWT is readable by anyone holding it. Do not put secrets in it.

## Interview tip
Mention security without waiting to be asked.

## Quick check
### Authentication or authorisation: "can this user delete it?"
Authorisation.
### Why hash passwords slowly?
To make guessing stolen hashes expensive.
