# Serverless functions

Four jobs in the platform are a poor fit for a long-running service. They are
either scheduled, bursty, or both — a container sitting idle for 23 hours to
run a one-minute sweep is waste, and a container sized for the worst burst of
image uploads is waste for the rest of the week.

| Function | Trigger | Why serverless |
|---|---|---|
| `overdue-sweep` | cron, hourly | Runs for seconds, then nothing to do for an hour |
| `image-compress` | event: `media.uploaded` | Bursty and CPU-bound; scales to zero between uploads |
| `attendance-alert` | event: `attendance.below_threshold` | Rare, tiny, and must not couple attendance to e-mail |
| `weekly-digest` | cron, Monday 06:00 | Once a week, reads from analytics only |

**Every handler is a pure function of its input.** It holds no state between
invocations, because the platform may start a fresh instance for every call and
destroy it afterwards. State belongs in the owning service, reached over HTTP.

## Running them

Locally, `node functions/invoke.js <name>` calls a handler exactly as the
platform would. That is also what the tests do, so the handlers are tested
without any FaaS installed.

In the Docker profile these deploy to **OpenFaaS** (`stack.yml`), self-hosted
on the same machine, because the College has no cloud account. Each handler is
written as a plain `handle(event)` export so the same file runs unchanged on
AWS Lambda — see `docs/adr/0006-serverless-platform.md`.

## Cold starts

A cold start is the delay the first invocation pays while the platform creates
a container. It is irrelevant for the three scheduled or background functions
— nobody is waiting. It would matter for anything on the request path, which is
why no request-path work is a function here.
