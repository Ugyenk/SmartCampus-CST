# 0004 — Row locking for the seat limit

**Status:** Accepted
**Date:** November 2026
**Affects:** enrolment, library-loans, events

## Context

A capped elective has 40 seats. Around 200 students submit for it within the
same few minutes, because registration opens at a published time and everyone
is waiting.

The obvious implementation is wrong:

```js
const taken = await countEnrolments(offeringId);
if (taken < capacity) {
  await insertEnrolment(offeringId, studentId);
}
```

Two requests arriving together both read 39, both conclude there is room, and
both insert. There are now 41 enrolments against 40 seats.

What makes this dangerous rather than merely incorrect:

- **Nothing throws.** No exception, no error log, no failed request.
- **It is invisible to code review.** The code reads correctly. It *is*
  correct, for one request at a time.
- **It is invisible to ordinary testing.** Every single-threaded test passes.
- **It is intermittent.** It needs two requests to interleave inside a window
  of a few milliseconds, so it may not appear in a term of light use and then
  appear four times on registration morning.
- **It is discovered in the lecture hall**, by a lecturer with 41 students and
  40 seats, weeks after the cause.

This is a **lost update** — a textbook race condition, and the single hardest
correctness requirement in the project.

## Options considered

### A. Count on read, check in the application — *rejected*

What is written above. Rejected: it is the bug.

### B. Optimistic locking — a version column and a retry

```sql
UPDATE offering SET seats_taken = seats_taken + 1, version = version + 1
 WHERE id = $1 AND version = $2;    -- 0 rows affected means someone beat us
```

Correct, and it does not hold a lock. It works well when collisions are rare.

**Rejected because collisions are not rare here.** 200 requests against one
row within a few minutes means the retry loop would be the normal path rather
than the exception, and a retry storm under exactly the load that matters is a
worse failure mode than a brief lock. Optimistic locking is the right answer
for the opposite traffic shape.

### C. Pessimistic locking — `SELECT ... FOR UPDATE` — **chosen**

```sql
BEGIN;
SELECT seats_taken FROM offering WHERE id = $1 FOR UPDATE;  -- row lock
INSERT INTO enrolment (...) VALUES (...);
UPDATE offering SET seats_taken = seats_taken + 1 WHERE id = $1;
COMMIT;
```

The second transaction waits at the `SELECT` until the first commits, then
reads 40 and correctly refuses. The lock is on one row for the duration of one
short transaction.

### D. Serialise through a queue — *rejected*

Put every claim on a queue and have a single consumer process them in order.
Correct, and it makes a synchronous question asynchronous: the student submits
and is told "we will let you know". For a seat they are competing for in real
time, that is a worse experience, and it introduces a single consumer as a
bottleneck and a single point of failure.

## Decision

**Pessimistic row locking, with the database as a second line of defence.**

The application takes the lock. The schema also refuses to hold a bad state,
independently:

```sql
CONSTRAINT seats_within_capacity CHECK (seats_taken <= capacity)
CONSTRAINT one_seat_per_student  UNIQUE (offering_id, student_id, status)
```

Two concurrent requests can both pass an application check. Neither can pass a
unique index. If the application logic is ever wrong, the transaction fails
loudly instead of quietly producing a 41st student.

In the local profile, where there is no database, `collection.atomic()`
serialises the same critical section through a promise queue. The guarantee is
identical and the rule is the same either way: **the count is never read
outside the lock.**

## Consequences

**Good**

- The seat limit cannot be exceeded. This is proven, not asserted — 200
  concurrent claims produce exactly 40 confirmed, 160 clean rejections and
  zero errors.
- Students who miss out are waitlisted inside the same locked step, so the
  waitlist cannot drift out of step with the seat count either.
- A withdrawal promotes the first waitlisted student inside the same lock, so
  a freed seat cannot be taken twice.

**Bad, and accepted**

- Claims against one offering serialise. 200 requests queue briefly rather
  than running in parallel. Measured at about 320 ms for all 200 locally — far
  below anything a student notices, and the correct trade.
- `enrolment` cannot move to a store without row-level locking. This rules out
  a document store for this service specifically, which is why it is on
  PostgreSQL while `fault-reporting` is on Mongo.
- A long-running transaction holding this lock would block registration. The
  transaction is three statements and holds nothing open across a network
  call.

## Verification

`test/enrolment-concurrency.test.js`. Remove the `atomic()` wrapper and the
test fails intermittently — which is the whole point of having it.
