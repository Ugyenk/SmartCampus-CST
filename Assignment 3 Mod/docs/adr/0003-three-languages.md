# 0003 — Three languages, no more

**Status:** Accepted
**Date:** November 2026

## Context

Microservices allow each service its own language. "Allow" is not "require",
and the number has to be chosen deliberately rather than drifted into.

## Decision

Two languages in the implementation, with a third documented for the
transactional services in the Docker profile:

| Language | Services | Why |
|---|---|---|
| **Node.js** | 18 | I/O-bound request handling. These services mostly wait on a database or another service, which is what an event loop is for |
| **Python** | 2 | `utilities-metering` and `analytics`. Both are data and statistics work — rolling baselines, aggregation, anomaly detection. The libraries are better and the code is shorter |
| **Java / Spring Boot** | documented | Proposed for the heavily transactional services. Not implemented in the time available; recorded here so the decision is visible rather than silently dropped |

## Why not more

Every additional language costs a toolchain, a CI configuration, a container
image, a dependency-update routine and — most expensively for a four-person
team — a reviewer who understands it. A team that cannot review a service
cannot maintain it.

A fourth language would have to earn all of that. None did.

## Why not fewer

`utilities-metering` and `analytics` are statistics, not request handling.
Writing a rolling baseline and a distribution in Node, in order to say the
project uses one language, would be a worse system defended by a tidier
sentence.

## Consequences

**Good**
- Each service is written in something suited to its work.
- Two toolchains, not six. Two Dockerfiles cover all twenty services.
- Any member of the team can review any service.

**Bad, and accepted**
- Shared code cannot be shared across the boundary. The service template,
  logger and error shape exist twice — once in `src/shared/`, once inside the
  Python services. The duplication is small and deliberate.
- A consistency risk: the Python services had no registry heartbeat until it
  was noticed that a registry restart dropped them from the platform. Fixed,
  and a reminder that cross-language consistency has to be checked rather than
  assumed.
