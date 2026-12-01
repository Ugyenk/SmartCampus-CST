# 0007 — No frontend framework

**Status:** Accepted
**Date:** November 2026

## Context

The platform needs a web client: sign in, report a fault, work through work
orders, claim an elective seat, see attendance and the analytics.

## Options considered

### A. React with a build toolchain — *rejected*

The default choice, and the one that would look most conventional in a
submission.

Rejected on a budget argument. The assessed outcomes are twenty services,
their interactions, the concurrency guarantee, the test strategy and the
project plan. A React toolchain adds a build step, a dependency tree, a
bundler configuration and a deployment target — real work, none of which
demonstrates anything the three modules are marking. With one week of team
time left, that work had to come out of the services.

### B. A server-rendered template engine — *rejected*

Puts rendering inside a service and gives the gateway a second
responsibility. The gateway's job is to authenticate, rate-limit, discover and
forward. Rendering HTML is not that.

### C. One self-contained HTML file — **chosen**

## Decision

`web/index.html`. One file, no build step, no dependencies. Served as a static
file by the API gateway, so the page and the API share an origin and there is
no CORS to configure.

The client talks to the gateway and nothing else, and has no idea which
service answers any given call — which is precisely the property the gateway
exists to provide, demonstrated rather than described.

## Consequences

**Good**
- No build. Edit the file, reload the page.
- One origin, so no CORS configuration anywhere.
- The client proves the gateway abstraction by depending on it completely.
- Easy to read in a viva: one file, and the fetch calls are visible.

**Bad, and accepted**
- No component reuse, so the table-rendering helper is hand-written.
- State is held in two module-level variables. Fine for seven screens; it
  would not be fine for seventy.
- No client-side test framework. The screens are checked for console errors
  with a headless browser instead, which catches the failure that matters
  (a screen that silently does not load) at a fraction of the cost.
- If the client grows, this decision should be revisited. It is recorded
  here so that revisiting it is a decision rather than a discovery.
