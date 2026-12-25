# ADR 0006: Add no limit on requests in flight for alpha

- Status: Superseded by [ADR 0009](0009-writes-wait-before-they-hold.md)
- Date: 2026-12-12

## Context

xotero bounds the resources a request can hold. The
[deadline table](../DESIGN.md#deadlines) lists the waits and slots. The
database pool has 10 connections, and a request waits at most 30 seconds for
one before it fails with 503. Statements and lock waits have their own
deadlines. Uploads, translation exports, and stream sockets have slots.
Buffered request bodies share a byte budget. A JSON list page holds at most
100 objects. The reverse proxy owns client header, body, and idle deadlines.
Nothing bounds how many requests wait at once.

Task 35 left open whether alpha needs that bound and asked for the
browser journey baselines, in `docs/TESTING.md` of the revision `pre-0.0.1`, to
decide it. Before measuring, the decision was written down: keep no limit if
one browser stays well under the pool size, and revisit if one browser holds
10 or more requests to xotero for longer than a brief burst.

One same-origin run of the Web Library VM check, instrumented for this
decision, measured from each journey's request journal how many requests to
xotero overlapped. The instrumentation also read the protocol and send time
of each response from Chromium. It is not part of the committed check. API,
session, and other xotero routes counted. Requests that a test answered
itself and responses from the HTTP cache did not. Every page spoke HTTP/2 to
the proxy, so Chromium's six connections per host did not cap the count.

- In 27 of the 28 journeys, at most 7 requests to xotero overlapped, in the
  PDF reader journey. Several of these journeys keep two or three pages open.
- The native stream journey loads three pages at once. Up to 11 requests
  overlapped there, 10 or more for 142 ms in all. Counted from the moment
  Chromium started sending each request, the peak was 9.
- Over the run, API reads took 35 ms at the median and 182 ms at the 95th
  percentile, and API writes 41 ms and 166 ms, measured in the browser.

These numbers come from one run in a VM with one CPU. They describe one user,
not several users at once. The run did not record how many pool connections
were in use.

## Decision

Alpha adds no limit on requests in flight.

## Consequences

- A burst larger than the pool waits for a connection, first come first
  served, and fails with 503 after 30 seconds. That wait is already a
  bounded queue. A second limit in front of it would add another queue and
  free nothing.
- A waiting request holds a task and, once authenticated, its buffered
  body. The body budget bounds the bodies. Memory under many idle waiters
  is not measured.
- Several active users can together exceed the pool. Measure that with a
  multi-user load before beta, and size the pool or add a limit from it.

## Alternatives

- A global semaphore in front of all routes. It would reject or queue early,
  but each admitted request still waits for the same pool. It also needs a
  number, and one browser's peak of 7 to 11 gives no basis for one.
- A limit per session or API key. It protects other users from one client,
  which matters once several users share a server. Revisit it with the
  multi-user measurement.
