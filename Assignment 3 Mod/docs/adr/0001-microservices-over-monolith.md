# 0001 — Microservices rather than a modular monolith

**Status:** Accepted
**Date:** November 2026

## Context

The platform covers five departments that work independently: Estates, the
Registry, the Hostel Office, the Mess, and the Library. The brief for WEB303
requires a microservice architecture with twenty services.

It is worth being honest that for a college of this size, a well-structured
modular monolith would be easier to build and far easier to operate. The case
for microservices here has to rest on something real.

## Options considered

### A. Modular monolith — *rejected*

One deployable, modules with enforced boundaries, one database with a schema
per module.

Genuinely attractive: no network between modules, no distributed transactions,
one thing to deploy, one log. Rejected because it does not meet the brief, and
because it loses the two properties below that do matter at CST.

### B. Microservices — **chosen**

### C. Microservices with a shared database — *rejected*

See ADR 0002. It looks like separation and is not.

## Decision

Twenty services, grouped by department.

The two properties that justify it beyond the brief:

1. **Independent failure.** Registration morning puts every student on
   `enrolment` at once. A monolith under that load slows down fault reporting,
   library loans and the mess headcount, because they share a process and a
   connection pool. Separate services mean a bad morning in one department is
   not a bad morning for the College.

2. **Independent deployment by owner.** Estates asks for a new fault category
   roughly every term. In a monolith that is a full redeploy with every
   department's code in it, so it waits for a window. Here it is one service,
   deployed by the team that owns it.

## Consequences

**Good**
- A department's change touches a department's service.
- `utilities-metering` can be Python and on TimescaleDB because its workload
  is different; nothing else has to agree.
- Load is isolated where it actually concentrates.

**Bad, and accepted**
- Twenty health checks, twenty log streams, a registry to find each other.
  Five of the twenty services exist only to make the other fifteen operable.
- No cross-service transaction. Consistency between services is eventual, via
  events, and every consumer has to be idempotent.
- No cross-service join, which is the reason `analytics` has to exist at all.
- A developer needs the whole stack running locally. This is why the
  single-process profile exists — `npm start` and four seconds, rather than
  Docker and six gigabytes.
