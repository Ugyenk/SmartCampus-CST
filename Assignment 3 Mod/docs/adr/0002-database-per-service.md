# 0002 — A database per service

**Status:** Accepted
**Date:** November 2026

## Context

Twenty services need somewhere to keep data. The decision is whether they
share.

## Options considered

### A. One shared database — *rejected*

Every service reads every table. Simple, fast, and it makes the twenty
services a distributed monolith: a column rename in one service breaks three
others, and nobody finds out until runtime. All the operational cost of
microservices with none of the independence.

### B. One database, a schema per service — *rejected*

Looks like separation. Is not. One connection string reaches every schema, so
the boundary holds exactly as long as everyone remembers it does — and the
first cross-schema join goes in at 2 a.m. under deadline pressure, by someone
who is right that it is the quickest fix.

A rule that depends on discipline is not a rule. It is a hope.

### C. A database per service — **chosen**

## Decision

Each service owns one database and is given credentials for that one only.
There is no route from one service's connection to another's data.

```sql
GRANT ALL PRIVILEGES ON DATABASE enrolment TO enrolment_svc;
```

`enrolment_svc` cannot read `students`, even if someone writes the query. The
boundary is enforced by the system, not remembered by the team.

## Consequences

**Good**
- A service's schema is genuinely private, so it can change without a
  cross-team negotiation.
- Each service picks the store that fits: Postgres where there are
  transactions, Mongo where the documents vary, Timescale where the data is a
  time series.
- One service's load cannot exhaust another's connection pool.

**Bad, and accepted**
- **No joins across services.** A report spanning faults, utilities and
  attendance cannot be a SQL query. This is the single largest cost of the
  decision, and `analytics` is the answer: it subscribes to events from every
  domain and builds its own read model.
- **Data is duplicated.** Analytics holds a copy of facts that originate
  elsewhere. That copy is seconds behind, which is acceptable for a report and
  would not be for a seat count.
- More databases to back up and monitor. In the Docker profile they are one
  Postgres cluster with thirteen databases, which keeps the operational burden
  reasonable while keeping the access boundary real.
