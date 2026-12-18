---
name: Secure Coding
description: Security rules for code that handles input, authentication, authorization, secrets, files, dependencies or errors. Load before changing server code, API routes, auth, uploads, redirects or package dependencies.
metadata:
  opencode/autoinvoke: true
---

# Secure Coding

Baseline for the code an agent writes. The list follows OWASP Top 10:2025 (the
final release of 2025) and the relevant requirements of OWASP ASVS 5.0.0.

**Verified against:** OWASP Top 10:2025 (final, December 2025),
OWASP ASVS 5.0.0 (30 May 2025), OWASP Cheat Sheet Series.
**Stack focus:** TypeScript, React, Node.js, browser clients.

## Load this skill when

- the change touches a server route, an API handler, authentication or
  authorization
- the change takes input from outside the system (query, body, header, file,
  webhook, message)
- the change reads or writes secrets, tokens, keys or personal data
- the change adds or updates a dependency, a lockfile or a build step
- the change handles files, paths, redirects or outbound requests
- the change changes error handling or logging

## The rules that matter most in practice

### A01 Broken access control (includes SSRF)

- Check authorization **on the server, per request, per resource**. A hidden
  button or a client-side route guard is not authorization.
- Derive the actor and the target from the request, never from a client-supplied
  identifier alone. Load the object by an id the user owns, then check.
- Never trust a URL from the client for an outbound request. Allowlist the
  hosts, resolve the host, and block private, link-local and metadata ranges.
- Never redirect to a URL that comes from the request without checking the host.

### A02 Security misconfiguration

- Deny by default. Every route, CORS origin, cookie flag and header is an
  explicit decision.
- Cookies: `HttpOnly`, `Secure`, `SameSite=Lax` or stricter, path scoped.
- Do not ship debug endpoints, sample credentials or verbose errors to the
  client. Errors carry a correlation id, not the internals.

### A03 Software supply chain failures

- Adding a dependency is a decision: name the reason, prefer the standard
  library, pin the version, let the lockfile change with it.
- Never install with `--force`, never ignore integrity checks, never use an
  unpinned `latest` in a build or deploy script.
- Do not add a package that fetches code at install time without a reason.

### A04 Cryptographic failures

- Use the platform: `crypto.randomBytes`, `crypto.subtle`, `argon2`/`scrypt`
  or `bcrypt` for passwords, `crypto.timingSafeEqual` for comparisons.
- TLS for transport. Never write your own crypto, never roll your own cipher.
- Compare secrets with a constant-time comparison, never with `===`.

### A05 Injection

- Never build SQL, shell commands, paths, LDAP or templates from input.
  Use parameters, `spawn` with an argument array, and allowlists.
- Escape for the sink you write to, not for the input you received.
- Validate at the boundary: type, range, length, format, enum, then trust the
  validated value inside.

### A06 Insecure design

- Threat-model the feature before you build it: who is the attacker, what do
  they want, what is the cheapest control that stops them.
- Add rate limits to anything that costs money, sends messages or creates
  state.
- Keep business rules in one place. A rule enforced in two places is a rule
  that will be enforced in one.

### A07 Authentication failures

- Passwords: a modern memory-hard hash with a per-user salt, never a fast hash.
- Sessions: rotate the identifier after login and after privilege changes.
  Store only a hash of the token. Give it an expiry and a revocation path.
- Multi-factor and lockout behaviour belong to the design, not to a later patch.
- Do not reveal whether an account exists.

### A08 Software or data integrity failures

- Verify signatures and checksums for artifacts you fetch.
- Never deserialize untrusted data with a type that can execute code.
  Validate against a schema instead.
- CI: no secret in the log, no unpinned action from an unknown repository.

### A09 Security logging and alerting failures

- Log the security events: login, logout, failed authentication, authorization
  denial, privilege change, data export. With actor, target, result and time.
- Log **without** the secret: no token, no password, no card number, no
  personal data beyond what is needed.
- An alert is only useful if somebody acts on it. Decide who reacts.

### A10 Mishandling of exceptional conditions

- Catch only what you can handle. Do not swallow an error silently.
- Fail closed: on an unexpected state, refuse the operation instead of
  continuing with a half-applied change.
- Use transactions for multi-step writes, or make the steps idempotent.
- Never reveal internals in an error message, and never let an exception
  message become the user-facing text.

## TypeScript and React specifics

- `dangerouslySetInnerHTML` is forbidden for untrusted content. Render text.
  When HTML is unavoidable, sanitize it with a maintained library.
- Validate and narrow everything from the outside: `unknown` in, a type out.
  A cast is not a validation.
- Do not put secrets in the bundle. Anything in the client is public. Keep
  secrets on the server, always.
- Escape by construction in React: text nodes are safe, `dangerouslySetInnerHTML`
  is not, `href` with a `javascript:` URL is not.
- Use `SameSite` cookies and CSRF tokens for state-changing requests from a
  browser. Do not rely on the `Origin` header alone.
- Remove secrets from the client bundle and from the logs. A key in the client
  is a published key.
- Rate limit by actor and by route, not globally.

## Before you commit

- [ ] Every input from outside is validated once, at the boundary.
- [ ] Every access decision is made on the server, per request.
- [ ] No secret in code, in logs, in errors, in the client bundle, in the
      lockfile of an untrusted registry.
- [ ] No new dependency without a written reason.
- [ ] Errors are handled, not swallowed, and they fail closed.
- [ ] The security events of this feature are logged, without secrets.
- [ ] The new dependency and the new route are listed in the report.

## Sources

- OWASP Top 10:2025 — https://owasp.org/Top10/
- OWASP ASVS 5.0.0 — https://asvs.owasp.org/
- OWASP Cheat Sheet Series — https://cheatsheetseries.owasp.org/
- OWASP DevSecOps Guideline (SAST, gate on new findings) —
  https://owasp.github.io/DevSecOpsGuideline/
