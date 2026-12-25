# ADR 0005: Reuse a signed download URL for each stored object

- Status: Accepted
- Replaced by: [ADR 1004](1004-files-in-the-bucket.md). Task 1110 deleted the code that followed
  this record
- Date: 2026-12-12

## Context

The Web Library opens a PDF by asking `file/view/url` for a signed URL and
fetching it with a plain `fetch`. xotero signed a new URL on every request.
The signature includes the signing time, so each URL differed. The browser
caches by URL, so it downloaded the whole file again on every reopen. RustFS
sent an `ETag` and `Last-Modified` but no `Cache-Control`.

The large PDF measurement, in `docs/TESTING.md` of the revision `pre-0.0.1`, put the download at
about 270 ms of a 3 s reopen of a 21 MB file on loopback. Over a 50 Mbit/s
link the same download takes about 3.4 s.

The dataserver at the pinned revision keeps the signed URL for each file
version in memcached for 45 seconds of its 60-second life
(`Zotero_Attachments::getTemporaryURL`). The Web Library reuses a URL it
received for 60 seconds within one page.

A blob key names one upload, and a new upload gets a new key. The bytes under
a key never change. A retired blob waits for the longest URL lifetime xotero
has issued, plus 60 seconds, before deletion.

## Decision

- `Storage` keeps the URL it signed for each blob key and response content
  type, with its expiry time. A later request for the same pair gets the same
  URL while at least 120 seconds of its life remain. After that, xotero signs
  a new URL and replaces the entry. The Web Library reuses a URL it received
  for up to 60 seconds, and the signing time is truncated to the second, so a
  60-second margin could hand out a URL that expires while the page still
  uses it. With a TTL of 120 seconds or less, xotero keeps nothing.
- The map holds at most 4,096 entries. An insert at capacity drops entries
  that can no longer be reused, then the entry that expires soonest.
- Every signed download carries `response-cache-control=private,
  max-age=<TTL>`, so the bucket sends that `Cache-Control` and the browser
  may keep the bytes.
- Each request still checks the file grant and records the signing TTL before
  it receives a URL. Reuse changes only the signing step.

## Consequences

- A reopen within the reuse window can read the PDF from the browser cache.
  The binary defaults to 300 seconds, giving about 3 minutes of reuse.
  The NixOS module defaults to 120 seconds, which disables reuse.
- The packaged Web Library, as `docs/UPSTREAM.md` of the revision `pre-0.0.1` records,
  now requests a URL when the user opens an attachment. It shares only
  pending requests. The server keeps the same 120-second margin.
- The browser decides what it caches. Chromium stores one response only up
  to an eighth of its cache. An incognito window keeps its cache in memory,
  50 MiB on a machine with 2.5 GiB of memory or more, so it does not cache a
  PDF over about 6 MiB there. A normal profile sizes its disk
  cache from free disk space, so a small disk can also leave a large PDF
  uncached. The browser check pins a 256 MiB disk cache to measure the
  cached path.
- No URL lives longer than before, so the blob retirement wait still covers
  every issued URL. A client that loses its grant still gets no URL. A URL
  issued earlier stays valid until it expires, as before.
- A copy in the browser cache can outlive its URL by up to the TTL. Only a
  browser that already fetched the bytes holds it.
- An entry is about 0.7 KB, so the map stays under about 4 MB. Each server
  process keeps its own map. Several processes would each sign their own URL,
  which costs cache hits only.
- A longer TTL widens the reuse window but keeps a leaked URL valid longer
  and delays blob deletion. The TTL stays an operator setting.

## Alternatives

- Sign with a time rounded down to a window, so the URL is the same without a
  map. rust-s3 0.38 always signs with the current time, so this needs a patch
  to the signing library.
- Cache PDFs in a service worker on the Web Library origin. This adds code
  that xotero must maintain inside the upstream UI's request path.
