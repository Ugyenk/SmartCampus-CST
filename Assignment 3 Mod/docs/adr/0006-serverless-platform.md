# 0006 — OpenFaaS, self-hosted

**Status:** Accepted
**Date:** November 2026

## Context

Four jobs are a poor fit for a long-running service: an hourly overdue sweep,
bursty image compression, a rare attendance alert, and a weekly digest. All
four are either scheduled or event-driven and idle most of the time.

WEB303 requires serverless functions. The question is which platform.

## Options considered

### A. AWS Lambda — *rejected as the primary target*

The best-documented option, and the College has no institutional cloud
account, no billing relationship and no procurement route to get one inside
this project. A deliverable the College cannot deploy is not a deliverable.

### B. Azure Functions / Google Cloud Functions — *rejected*

Same objection.

### C. OpenFaaS, self-hosted — **chosen**

Runs on the same hardware as everything else. No cloud account, no billing, no
procurement. The handlers are plain `handle(event)` exports with no
platform-specific types in the signature, so the same files run on Lambda
unchanged if the College ever gets an account.

### D. Not using functions at all — *rejected*

Put the four jobs in a service with a cron library. It would work. It would
also mean a container sized for the worst burst of image uploads sitting idle
for the rest of the week, and it would not meet the brief.

## Decision

OpenFaaS in the Docker profile; `node functions/invoke.js <name>` locally,
which calls a handler exactly as the platform would — one JSON event in, one
JSON result out, no state carried between invocations.

That local invoker is what lets the functions be tested with no FaaS
installed.

## The four functions

| Function | Trigger | Why not a service |
|---|---|---|
| `overdue-sweep` | cron, hourly | Runs for about a second, then nothing for an hour |
| `image-compress` | `media.uploaded` | Bursty and CPU-bound. Nothing for an hour, then forty phone photos in ten minutes after a power cut. A container sized for the burst is idle almost always; one sized for the average falls over in the burst |
| `attendance-alert` | `attendance.below_threshold` | Rare and tiny, and it keeps the attendance service out of the business of sending e-mail |
| `weekly-digest` | cron, Monday 06:00 | Once a week, read-only |

## Cold starts

A cold start is the delay the first invocation pays while the platform creates
a container — typically a second or two.

It is irrelevant for all four of these, because nobody is waiting on any of
them. It would matter on the request path, which is exactly why **no
request-path work is a function here.** A student claiming a seat must not
wait for a container to start.

## Consequences

**Good**
- Nothing is paid for, in memory or in money, while the functions are idle.
- Image compression scales out for a burst and back to zero afterwards.
- The attendance service publishes a fact and is finished; what anyone does
  about it is somebody else's code.

**Bad, and accepted**
- A function holds no state, so everything it needs comes from the event or
  from an HTTP call to the owning service. `image-compress` fetches the
  original and hands the derivative back rather than storing anything.
- A cron platform guarantees at-least-once, so every function is idempotent:
  `overdue-sweep` run twice in an hour produces one escalation, because the
  services it calls refuse the second flag.
- OpenFaaS is one more thing to operate. It is one container and a CLI.
