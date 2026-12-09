# core

```ts
import { createMemoryCache, HttpError, RateLimitError } from 'music-api-toolkit/core';
```

The parts every provider module is built from: the typed errors, the `fetch` abstraction, timeout
and retry helpers, the limiters, the `Cache` contract with its in-memory default, the `Logger`
interface and the User-Agent helper. You need this page when you

- catch and classify errors,
- plug in your own cache, `fetch` or logger,
- build a client for another provider on the same primitives.

The module has no state of its own, reads no environment variable and sends no header by itself.
Everything on this page is exported from `music-api-toolkit/core` and from the root entry
`music-api-toolkit`; the [Exports](#exports) section at the end lists every name.

## Errors

Every error the library throws on purpose extends `MusicApiError`; `instanceof MusicApiError`
separates them from programming errors. Each carries `provider`, the short module name
(`'wikimedia'`, `'musicbrainz'`, `'apple-music'`, `'ticketmaster'`, …), when it belongs to one.

| Class            | Extends         | Thrown when                                                                                                                                         | Extra fields                              |
| ---------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `MusicApiError`  | `Error`         | Base class; provider modules subclass it for answers that arrived but are no statement                                                              | `provider?`, `cause?`                     |
| `ConfigError`    | `MusicApiError` | A factory or helper is called with an invalid configuration (User-Agent, missing `fetch`, limits, TTLs, an unknown option)                          |                                           |
| `TimeoutError`   | `MusicApiError` | No complete answer, headers and body, within the budget                                                                                             | `timeoutMs`                               |
| `NetworkError`   | `MusicApiError` | `fetch` itself rejected, the body read failed (DNS, reset, offline), or what `fetch` resolved with is not a response; `cause` is a redacted summary |                                           |
| `HttpError`      | `MusicApiError` | A non-ok status the module does not treat as a definitive miss                                                                                      | `status`, `url`, `code?`, `retryAfterMs?` |
| `RateLimitError` | `HttpError`     | HTTP 429, and what a provider module classifies as a throttle in its place                                                                          | as `HttpError`                            |
| `ParseError`     | `MusicApiError` | An ok status whose body is not JSON, or not the JSON value the endpoint answers with; `cause` is a redacted summary                                 | `url`                                     |

Every constructor is `(message, options)`; the option types are exported (`MusicApiErrorOptions`,
`TimeoutErrorOptions`, `NetworkErrorOptions`, `HttpErrorOptions`, `ParseErrorOptions`).
`NetworkErrorOptions` takes `url` and `secrets`, `ParseErrorOptions` takes `secrets`: neither is
stored on the error, they only tell the constructor what to take out of the message and the cause.

`url` on `HttpError` and `ParseError` is always redacted to origin and path (`redactUrl`): a query
string can carry an API key, and it must not reach a log or a crash report.

`NetworkError` is built to be logged whatever the fetch implementation threw. Some implementations
put the full request URL, query string included, into the message or into fields of their error.
Its `cause` is therefore never the original object but a summary of it:

- an object becomes a new `Error` that carries the original's `name`, its `message`, a string or
  numeric `code`, and the same summary of the original's own `cause`, four levels deep. The texts
  go through `redactText`; no other field of the original (`url`, `request`, `stack`) is copied;
- a string stays a string, through `redactText`; any other primitive is kept as it is;
- a function, `null` and `undefined` leave no cause.

`ParseError` summarises its `cause` the same way, and `requestJson` additionally removes the piece
of the body a JSON parser quotes in its message. To test what failed, read `cause.name` and
`cause.code`; `instanceof` on the cause does not see the original class.

The `secrets` option names the tokens and keys a request carried in a header, which the URL cannot
name. Each is taken out of the message and of every level of the cause in the spellings
`redactText` knows. A secret that is neither passed there nor part of the URL, and stands under
none of the names `redactText` looks for, stays in the text.

The same split holds in every module:

- an invalid factory configuration throws `ConfigError` when the factory is called. The core
  helpers that take options (`createSemaphore`, `createRateLimiter`, `createMemoryCache`, `retry`,
  `resolveFetch`, the User-Agent helpers) throw it too;
- an invalid argument of a call (an id that is not an id, a limit out of range, an unknown
  priority) is the built-in `TypeError` or `RangeError`, not a `MusicApiError`;
- the one exception is a Ticketmaster page past the deep-paging cap: `TicketmasterDeepPagingError`
  from `music-api-toolkit/ticketmaster`, which extends `MusicApiError`. The call is refused before
  it is sent.

```ts
import { HttpError, MusicApiError, RateLimitError, TimeoutError } from 'music-api-toolkit/core';

function describeFailure(error: unknown): string {
  if (error instanceof RateLimitError) {
    return `throttled by ${error.provider ?? 'a provider'}, retry in ${error.retryAfterMs ?? '?'} ms`;
  }
  if (error instanceof HttpError) return `HTTP ${error.status} from ${error.url}`;
  if (error instanceof TimeoutError) return `no answer within ${error.timeoutMs} ms`;
  if (error instanceof MusicApiError) return error.message;
  throw error; // a bug, not a provider failure
}
```

The build shares one copy of these classes between all entry points, so an error thrown through
`music-api-toolkit/ticketmaster` passes `instanceof` against a class imported from
`music-api-toolkit/core`.

## Transport

| Export                   | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FetchLike`              | The structural type of any fetch: `(url, init?) => Promise<response>`, with `FetchInitLike` (`headers`, `signal`), `FetchResponseLike` (`ok`, `status`, `headers`, `json()`, `text()`) and `ResponseHeadersLike` (`get(name)`) for its parts. The platform `fetch`, a framework's replacement and a test fake all satisfy it. Every request is a GET. The library reads a response through `text()` only; the type still requires `json()`, so a hand-written fake declares both.                                                                                                                                                                                                                    |
| `resolveFetch`           | `resolveFetch(fetch?)`: the injected fetch, else the platform one; `ConfigError` when neither exists or the given value is not a function. Looked up when a factory runs, never at module load.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `requestJson`            | One GET, one attempt, no limiter: `requestJson(fetch, request)` with a `JsonRequest` `{ provider, url, headers?, timeoutMs?, secrets? }`, resolving with a `JsonResponse` `{ ok, status, headers, data }`. Never throws for an HTTP status; throws `TimeoutError`, `NetworkError` (the request or the body read failed, or `fetch` resolved with something that is not a response) or `ParseError`. Sends no header of its own. On a non-ok status `data` is the parsed error body, or `undefined` when that is not JSON. `timeoutMs` defaults to `DEFAULT_TIMEOUT_MS`; `secrets` are the tokens and keys the request carries outside its URL, taken out of a thrown `NetworkError` or `ParseError`. |
| `toHttpError`            | `toHttpError(request, response, code?)`: the error for a non-ok response: `RateLimitError` on 429, else `HttpError`, with `retryAfterMs` from `Retry-After` and the provider's error `code` when you pass one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `withTimeout`            | `withTimeout(timeoutMs, run, options?)` runs a function with an abort signal and a deadline. At the deadline the signal aborts and the promise rejects with `TimeoutError`, whether or not the function honours the signal. It fits around any call that may never settle; a `run` that throws synchronously rejects. `options.provider` is carried on the error.                                                                                                                                                                                                                                                                                                                                    |
| `DEFAULT_TIMEOUT_MS`     | `15000`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `MAX_TIMER_MS`           | `2 ** 31 - 1`, the longest delay a platform timer takes. A timeout budget above it is cut to it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `sleep`                  | Resolves after the given milliseconds; a delay above `MAX_TIMER_MS` is waited out in parts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `retry`                  | `retry(run, options)` with `RetryOptions` `{ attempts, delay(error, attempt) }`: calls `run(attempt)` until it resolves, `delay` returns `null`, or `attempts` (the first included) is used up; then rethrows the last error unchanged. Rejects with `ConfigError` when `attempts` is not a positive integer.                                                                                                                                                                                                                                                                                                                                                                                        |
| `httpRetryDelay`         | `httpRetryDelay(options?)`, the standard `delay` for `retry`: retries an `HttpError` with status 429, 500, 502, 503 or 504 after `backoffDelay`. Returns `null` (no retry) when the error's `retryAfterMs` is above `maxMs`, and for everything else, timeouts and network failures included.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `backoffDelay`           | `backoffDelay(attempt, options?)`: `min(retryAfterMs ?? baseMs * 2^attempt, maxMs) + random() * jitterMs`; `attempt` is the 0-based index of the attempt that just failed. Options are `BackoffOptions` plus `retryAfterMs`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `retryAfterExceeds`      | `retryAfterExceeds(retryAfterMs, maxMs?)`: `true` when the server asked for a longer pause than `maxMs` (default `DEFAULT_BACKOFF_MAX_MS`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `DEFAULT_BACKOFF_MAX_MS` | `10000`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `parseRetryAfter`        | `parseRetryAfter(value, now?)`: `Retry-After` in milliseconds, from delta-seconds (fractions accepted) or an HTTP date; `undefined` when missing, unparsable, zero or negative. Of a header sent twice the first value counts. The result is not bounded: cap it before sleeping on it.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `redactUrl`              | Origin and path of a URL; query, fragment and credentials dropped. The path is kept as it is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `redactText`             | `redactText(text, url?, secrets?)`: running text (a foreign error message) with what may be a secret taken out. See below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

`redactText` removes, in this order:

- each value in `secrets`, as given, trimmed, percent-encoded and in base64 (standard and URL-safe
  alphabet). Values under four characters are skipped;
- with the request's `url`: each literal occurrence of that URL's query string, fragment, userinfo
  and parameter values of four characters or more;
- every URL in the text, cut down as `redactUrl` does, and a bare query string;
- what follows `Authorization:`, a `Bearer …` or `Basic …` credential of eight characters or more,
  and the value after a name such as `apikey=`, `api_key:`, `access_token=`, `token=`, `secret=`,
  `password=`.

Its limits: a secret is found only in those spellings and under those names. Another letter case,
a value cut in two, a hash, or base64 as part of a longer encoded string are not recognised, and
text that merely resembles a credential (`token: expected`) loses the word after the name.

`BackoffOptions` defaults: `baseMs` 500, `maxMs` `DEFAULT_BACKOFF_MAX_MS` (also the ceiling for a
server-named `Retry-After`), `jitterMs` 500, `random` `Math.random` (injectable, a number in
[0, 1) per call).

The cap bounds the wait; it does not make an early retry right. A request the server asked to hold
back for longer than `maxMs` is not retried: a retry after the capped delay is one more request the
server has just said it will refuse. `httpRetryDelay` returns `null` in that case and the error
surfaces at once, carrying `retryAfterMs`. A hand-written `delay` checks `retryAfterExceeds` for
the same effect.

The published types never name the global `AbortSignal`. The signal in `FetchInitLike` and in
`withTimeout`'s `run` is `PlatformAbortSignal`: the platform's own `AbortSignal` type where your
project declares one (the DOM lib, `@types/node`, React Native's types), else the exported
structural `AbortSignalLike` (`aborted`, `addEventListener`, `removeEventListener`). The global
`fetch` is therefore assignable to `FetchLike` without a cast, and a hand-written fetch in a
project without platform types can type its `init.signal` as `AbortSignalLike`.

A timeout covers the request and the body read. A fetch resolves on the response headers, and a
body that drips in slowly is the stall that otherwise never ends.

`retry` holds nothing between attempts. A caller that takes a limiter slot does so inside the
function it passes, so the slot is free during the pause:

```ts
import {
  createSemaphore,
  httpRetryDelay,
  requestJson,
  resolveFetch,
  retry,
  toHttpError,
} from 'music-api-toolkit/core';

const fetch = resolveFetch();
const slots = createSemaphore(2);

async function getJson(url: string): Promise<unknown> {
  return retry(
    () =>
      slots.run(async () => {
        const request = { provider: 'example', url };
        const response = await requestJson(fetch, request);
        if (!response.ok) throw toHttpError(request, response);
        return response.data;
      }),
    { attempts: 3, delay: httpRetryDelay() },
  );
}
```

## Limiters

### `createSemaphore(concurrency)`

At most `concurrency` tasks at once, as a `Semaphore`. `createSemaphore(1)` is the serial gate. A
`concurrency` that is not a positive integer throws `ConfigError`.

| Member                | Behaviour                                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `run(task, priority)` | Runs `task` once a slot is free and releases the slot when it settles. Waiters are served by ascending `priority` (default 0), first come first served within one. |
| `pause(ms)`           | Holds back, for `ms` from now (the longer of this and a pause already in force), every task that gets its slot from now on. Running tasks are not touched.         |

Put it around the single request, not around a caller's loop: one logical lookup may fan out
several requests.

### `createRateLimiter(options)`

`RateLimiterOptions`, returning a `RateLimiter`:

| Option         | Default                      | Meaning                                                                                    |
| -------------- | ---------------------------- | ------------------------------------------------------------------------------------------ |
| `maxPerWindow` | none                         | At most this many dispatches inside any span of `windowMs`. A positive integer.            |
| `windowMs`     | `1000`                       | Length of the sliding window. A positive number.                                           |
| `minSpacingMs` | `0`                          | Minimum gap between two dispatches, start to start.                                        |
| `marginMs`     | `DEFAULT_RATE_MARGIN_MS` (5) | Added to `windowMs` and to a positive `minSpacingMs` before either is measured. See below. |

One of `maxPerWindow` and a positive `minSpacingMs` is required; a value outside its range is a
`ConfigError`.

The margin is what makes the budget hold on a real clock: a clock that counts whole milliseconds
reads a span up to a millisecond long or short, a timer may fire a millisecond early, and a
request leaves a moment after its turn was handed out. With the default, a window of 1000 ms is
measured as 1005 ms and a spacing of 500 ms as 505 ms. `marginMs: 0` gives the bare arithmetic,
which is right only on a clock a test drives itself.

| Member                       | Behaviour                                                                                                                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `acquire(priority)`          | Resolves when the caller may send one request; send at once, the limits are kept between the moments the turns are handed out. Ascending priority (default 0), first come first served within one. Rejects while blocked.  |
| `pause(ms)`                  | No dispatch for `ms` from now (the longer of this and a pause already in force).                                                                                                                                           |
| `block(untilEpochMs, error)` | Until that time, every queued waiter and every new `acquire` rejects with `error`: the budget is known to be spent. A call that ends before a block already in force changes nothing: the longer block and its error stay. |
| `blockedUntil()`             | The epoch milliseconds a block lasts until, or 0.                                                                                                                                                                          |

Spacing is start to start: the limiter does not wait for a request to finish, so a stalled request
does not hold the turn behind it. Combine it with `createSemaphore(1)` where strictly serial
execution is wanted. Call `acquire` for real network requests only; a cache hit must never wait
there.

### `mapWithConcurrency(items, limit, task)`

Runs `task` over `items` with at most `limit` running at once and returns the results in input
order; `task` receives `(item, index)`. The first rejection rejects the whole call. It bounds
promise pressure, not request rate: the rate belongs to a limiter at the request. After a rejection
the other workers finish the item they hold and take no further one. A `limit` below one runs one
at a time.

## The Cache contract

Every caching module (apple-music, wikidata, wikipedia, identity, ticketmaster) takes the same
option in its factory configuration. The Wikimedia and MusicBrainz clients store nothing and have
no such option.

| `cache` option | Result                                                                                                                                                                              |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| omitted        | The client creates its own `createMemoryCache()`.                                                                                                                                   |
| `false`        | The client stores nothing; concurrent identical calls still share one request. The Ticketmaster client keeps its own memory (search memo, event index, package memo) empty as well. |
| a `Cache`      | Your implementation. Several clients may share one: every key starts with its module's prefix.                                                                                      |

`resolveCache(cache)` is the function that implements this rule: for `false` it returns a memory
cache with `maxEntries: 0`. With `cache: false` no stored copy exists, so nothing can answer a
failed read either.

| Method                                | Returns                         |
| ------------------------------------- | ------------------------------- |
| `wrap(key, ttlMs, fetcher, options?)` | `Promise<T>`                    |
| `peek(key)`                           | `Promise<CachePeek<T> \| null>` |
| `clear(prefixes?)`                    | `void`                          |

`Cache` is a policy, not a key-value store. An implementation must guarantee:

1. Within the TTL of a successful fetch (`ttlMs`, or `ttlFor(value)` when given), `wrap` answers
   from the store without calling `fetcher`.
2. Concurrent `wrap` calls for one key share one `fetcher` call. The in-flight entry is registered
   synchronously, before any `await`: with anything asynchronous in front of it, a burst for one
   key passes the check as a whole and sends one request each.
3. A fetcher that throws stores nothing. A resolved `null` is stored: a remembered miss.
4. The failure rule. When the fetcher throws, `wrap` resolves with a stored copy instead of
   rejecting if and only if all of these hold:
   - the copy is the kept one (see `persist`, `shouldPersist`), which may be older than its TTL,
     or it is the fresh copy a `refresh` skipped;
   - its value is neither `null` nor `undefined`: a remembered miss never answers a failure;
   - `staleIfError(error, ageMs, value)`, when given, does not return `false`.

   Otherwise it rejects with the fetcher's error, unchanged. A failure is never turned into
   "nothing there". An implementation may go on answering from that copy for a short while without
   calling the fetcher. Every such read is still an answer to a failure: the three conditions are
   checked again with the read's own options, the copy's age at that moment and the error it first
   answered, and the fetcher runs when they no longer hold.

5. `refresh: true` skips a fresh entry and runs the fetcher. Stored copies are not cleared first:
   whether one may answer a failed refresh is decided by rule 4, that is by the caller's
   `staleIfError`. A request already in flight for the key is joined.

The first caller's fetcher and options are the ones that count for a flight. A fetcher must not
`wrap` its own key: it would join itself and never settle. An implementation may also serve a
stored copy younger than its TTL at once and revalidate it in the background (see `quotaBound`);
callers must not depend on that either way.

`peek` returns the stored copy without a TTL check, without fetching and without counting as a
use: the caller compares `ageMs`, the time since the value was stored, with its own TTL. It returns
`null` when nothing is stored. How long a copy past its TTL stays visible is the implementation's
matter: the in-memory default hides one older than its `maxStaleMs`. `clear(prefixes)` drops the
entries whose key starts with one of the prefixes; requests in flight stay joinable and still store
their result. `clear()` drops everything and detaches the requests in flight, which still answer
their callers but store nothing.

### Wrap options

| Option          | Default                                                  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `refresh`       | `false`                                                  | The caller wants the network (rule 5).                                                                                                                                                                                                                                                                                                                                                                       |
| `persist`       | `true`                                                   | `false` keeps the key out of durable storage and gives it no stale fallback: for high-cardinality keys such as typed search terms.                                                                                                                                                                                                                                                                           |
| `shouldPersist` | always                                                   | Return `false` for a valid answer that is not worth keeping (an empty assembled list): it is held for its TTL but does not replace the kept copy.                                                                                                                                                                                                                                                            |
| `ttlFor`        | `ttlMs`                                                  | `(value) => ttlMs` for this value: a miss usually deserves a shorter life than a hit. A result that is not a positive finite number returns the value without storing it (a partial answer that must not be remembered); what was stored before stays.                                                                                                                                                       |
| `staleIfError`  | every error, any age the cache holds, any non-null value | `(error, ageMs, value) => boolean`: whether the stored copy `value`, stored `ageMs` ago, may answer this error. Return `false` for an error no old copy should hide (a rejected credential), for a copy too old, and for a value that means "nothing there" (an empty list, a zero series). Asked again on every read the copy would answer because of a failure. A predicate that throws counts as `false`. |
| `quotaBound`    | `false`                                                  | The fetch spends a scarce shared budget. An implementation that revalidates in the background must pace that for this key.                                                                                                                                                                                                                                                                                   |

`neverStale` is the ready-made `staleIfError` for a key whose stored copy must never answer a
failure.

### `staleOnError`: may a failed read be answered from an older copy

Every client of this library that caches takes the same setting, `staleOnError`, with the same
three values:

| Value                 | A read without `refresh` whose request fails | A `refresh: true` whose request fails     |
| --------------------- | -------------------------------------------- | ----------------------------------------- |
| `'never'`             | rejects                                      | rejects                                   |
| `'reads'`             | may be answered from an older stored copy    | rejects                                   |
| `'reads-and-refresh'` | may be answered from an older stored copy    | may be answered from an older stored copy |

`'reads-and-refresh'` is the mode for a reload that keeps showing what it had when the reload
fails. `refresh: true` always goes to the network first, in every mode; the mode only decides what
a failure turns into.

Whatever the mode, the rule has four fixed parts:

1. The copy is no older than the client's `ttl.maxStaleMs`, measured from when it was stored. `0`
   switches stale answers off like `'never'` does.
2. A stored miss never answers a failure: `null`, an empty list, an empty result, a zero series.
   A remembered "nothing there" is no evidence once the source cannot be asked.
3. Never after HTTP 401 or 403 from a provider that takes a credential (Apple Music,
   Ticketmaster): a rejected token or key must be seen. The Wikimedia hosts take no credential and
   use 403 for a missing User-Agent and as a throttle status, so there it is a failure like any
   other. An invalid call argument (`TypeError`, `RangeError`) is never answered either.
4. Every answer from an older copy is signalled, so it can be told from a fresh one: the client's
   `onStale` callback (apple-music, wikidata, wikipedia, ticketmaster), or `stale: true` in the
   result (identity).

Each module keeps the default that fits its data:

| Module              | Default   | Signal                                         | `ttl.maxStaleMs` default       |
| ------------------- | --------- | ---------------------------------------------- | ------------------------------ |
| apple-music         | `'never'` | `onStale(StaleAnswerEvent)`                    | 24 hours                       |
| wikidata, wikipedia | `'never'` | `onStale(StaleAnswerEvent)`                    | 30 days                        |
| identity            | `'reads'` | `stale: true`, `staleAgeMs`, `error` in result | 30 days                        |
| ticketmaster        | `'reads'` | `onStale(TicketmasterStaleEvent)`              | 24 hours, which is the ceiling |

`StaleAnswerEvent` is `{ key, ageMs, error }`: the cache key of the copy (it names the module, the
kind of read and its subject, and never carries a secret; its shape is internal), the copy's age
and the failure it answered. A callback that throws or rejects never fails the read. Callers that
joined one request share its one signal. musicbrainz and wikimedia do not cache and have no such
setting.

With an injected cache the setting relies on that cache keeping the contract above: it asks
`staleIfError` before it answers a failure, on every such read, and for `'reads-and-refresh'` it
answers a failed refresh from the copy the refresh skipped.

For a module of your own, `wrapWithStaleOnError(cache, key, ttlMs, fetcher, options)` is
`cache.wrap` under this rule (`staleOnError`, `maxStaleMs`, `credentialed`, `isMiss`, `refuses`,
`onStale`, plus the wrap options), `resolveStaleOnError(value, fallback, provider)` validates the
config value (`ConfigError` otherwise), and `staleOnErrorCovers(mode, refresh)` is the table above
as a function.

### Keys

Keys are opaque strings of the shape `<module>:<scope>:v1:…`. Each carries everything its answer
depends on (storefront, language, option values) behind the module prefix, a scope and a version
segment:

| Module       | Prefix          |
| ------------ | --------------- |
| apple-music  | `apple-music:`  |
| wikidata     | `wikidata:`     |
| wikipedia    | `wikipedia:`    |
| identity     | `identity:`     |
| ticketmaster | `ticketmaster:` |

The prefixes are stable and are what `clear(['apple-music:'])` is for. Everything after the prefix
is not public API and may change between releases; do not parse it. No key contains an API key or a
token.

### The in-memory default

`createMemoryCache(options)` holds entries for one process, with no persistence.

| Option       | Default | Meaning                                                                                                                                                                       |
| ------------ | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxEntries` | `500`   | Entry cap; the least recently used entry goes first. With `0` nothing is stored (de-duplication only).                                                                        |
| `maxStaleMs` | 30 days | The oldest kept copy that may still answer a failed fetch, measured from the moment it was stored (the age `staleIfError` and `peek` report). `0` switches stale answers off. |

Both options are validated, and an option under any other name is refused (`ConfigError`). What a key gets past its expiry is `maxStaleMs` minus
its TTL, so a value at or below the longest TTL in use leaves those keys with no stale answer at
all. The longest default TTL in this library is 7 days. A module whose data must not be shown that
long narrows the bound per key with `staleIfError`.

A copy that answered a failure is served for up to five minutes (or the key's TTL, when that is
shorter) without asking again, so re-reads during an outage do not re-run every fetcher. Each of
those reads is checked against rule 4 again, and a read with `refresh` always runs the fetcher.

### A persistent cache over your app's store

The adapter below implements the contract over any asynchronous string store: React Native's
AsyncStorage, a table, one file per key. It maps the library's keys to storage keys
(`encodeURIComponent` behind a namespace), which keeps them safe for a file system and keeps
prefix deletion working, because the encoding of a prefix is a prefix of the encoding.

```ts
import type { Cache, CachePeek, CacheWrapOptions } from 'music-api-toolkit/core';

/** What your store has to offer. */
export interface KeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}

interface StoredEntry {
  value: unknown;
  storedAt: number;
  expiresAt: number;
}

interface Flight {
  promise: Promise<unknown>;
  detached: boolean;
}

export interface PersistentCacheOptions {
  /** Prepended to every storage key, so the cache can share a store with other data. */
  namespace?: string;
  /** The oldest stored copy that may still answer a failed fetch. Default 30 days. */
  maxStaleMs?: number;
}

export function createPersistentCache(store: KeyValueStore, options?: PersistentCacheOptions): Cache {
  const namespace = options?.namespace ?? 'music-api-toolkit/';
  const maxStaleMs = options?.maxStaleMs ?? 30 * 24 * 60 * 60 * 1000;
  const flights = new Map<string, Flight>();
  /** Entries that must not reach the store: `persist: false` and `shouldPersist() === false`. */
  const memory = new Map<string, StoredEntry>();

  function storageKey(key: string): string {
    return namespace + encodeURIComponent(key);
  }

  async function readStored(key: string): Promise<StoredEntry | null> {
    try {
      const raw = await store.getItem(storageKey(key));
      return raw === null ? null : (JSON.parse(raw) as StoredEntry);
    } catch {
      return null; // an unreadable entry is a missing entry
    }
  }

  /** The failure rule of the contract (rule 4), for one stored copy. */
  function mayAnswer<T>(
    copy: StoredEntry,
    error: unknown,
    wrapOptions: CacheWrapOptions<T> | undefined,
  ): boolean {
    // A remembered miss is no evidence once the source cannot be asked. JSON drops a stored
    // `undefined`, so it comes back as a missing field: both are tested.
    if (copy.value === null || copy.value === undefined) return false;
    const now = Date.now();
    // The age since the copy was STORED, read from the store: it survives a restart.
    const ageMs = now - copy.storedAt;
    if (ageMs > maxStaleMs && copy.expiresAt <= now) return false;
    if (wrapOptions?.staleIfError === undefined) return true;
    try {
      // The module's own bound: an age limit, an error it will not hide, its shape of a miss.
      return wrapOptions.staleIfError(error, ageMs, copy.value as T) !== false;
    } catch {
      return false; // a predicate that throws has not agreed
    }
  }

  async function load<T>(
    flight: Flight,
    key: string,
    ttlMs: number,
    fetcher: () => Promise<T>,
    wrapOptions: CacheWrapOptions<T> | undefined,
  ): Promise<T> {
    try {
      const persisted = wrapOptions?.persist !== false;
      const held = memory.get(key);
      const stored = persisted ? await readStored(key) : null;
      const newest =
        held !== undefined && (stored === null || held.storedAt >= stored.storedAt) ? held : stored;
      const fresh = newest !== null && newest.expiresAt > Date.now() ? newest : null;
      if (fresh !== null && wrapOptions?.refresh !== true) return fresh.value as T;

      let value: T;
      try {
        value = await fetcher();
      } catch (error) {
        // The kept copy first, which may be past its TTL; then the fresh copy a refresh
        // skipped, the only one a key outside the store has. After a full clear: neither.
        for (const copy of flight.detached ? [] : [stored, fresh]) {
          if (copy !== null && mayAnswer(copy, error, wrapOptions)) return copy.value as T;
        }
        throw error;
      }

      const ttl = wrapOptions?.ttlFor ? wrapOptions.ttlFor(value) : ttlMs;
      if (!flight.detached && Number.isFinite(ttl) && ttl > 0) {
        const now = Date.now();
        const entry: StoredEntry = { value, storedAt: now, expiresAt: now + ttl };
        if (persisted && wrapOptions?.shouldPersist?.(value) !== false) {
          memory.delete(key);
          // A failed write costs the entry, never the answer.
          await store.setItem(storageKey(key), JSON.stringify(entry)).catch(() => undefined);
        } else {
          memory.set(key, entry);
        }
      }
      return value;
    } finally {
      if (flights.get(key) === flight) flights.delete(key);
    }
  }

  function wrap<T>(
    key: string,
    ttlMs: number,
    fetcher: () => Promise<T>,
    wrapOptions?: CacheWrapOptions<T>,
  ): Promise<T> {
    const running = flights.get(key);
    if (running !== undefined) return running.promise as Promise<T>;
    // Registered before the first await: the store is read INSIDE the flight.
    let settle!: (result: Promise<T>) => void;
    const promise = new Promise<T>((resolve) => {
      settle = resolve;
    });
    const flight: Flight = { promise, detached: false };
    flights.set(key, flight);
    settle(load(flight, key, ttlMs, fetcher, wrapOptions));
    return promise;
  }

  async function peek<T>(key: string): Promise<CachePeek<T> | null> {
    const held = memory.get(key);
    const stored = await readStored(key);
    const newest =
      held !== undefined && (stored === null || held.storedAt >= stored.storedAt) ? held : stored;
    return newest === null ? null : { value: newest.value as T, ageMs: Date.now() - newest.storedAt };
  }

  async function removeStored(prefixes: readonly string[]): Promise<void> {
    const wanted = prefixes.map((prefix) => storageKey(prefix));
    const keys = await store.getAllKeys();
    await Promise.all(
      keys
        .filter((key) => wanted.some((prefix) => key.startsWith(prefix)))
        .map((key) => store.removeItem(key)),
    );
  }

  function clear(prefixes?: readonly string[]): void {
    if (prefixes === undefined) {
      for (const flight of flights.values()) flight.detached = true;
      flights.clear();
      memory.clear();
    } else {
      for (const key of [...memory.keys()]) {
        if (prefixes.some((prefix) => key.startsWith(prefix))) memory.delete(key);
      }
    }
    // `clear` is synchronous by contract; the store is emptied in the background.
    void removeStored(prefixes ?? ['']).catch(() => undefined);
  }

  return { wrap, peek, clear };
}
```

Use it for one client or for all of them:

```ts
declare const appStore: KeyValueStore;

// Pass `cache` to any client: createTicketmasterClient({ apiKey, cache }),
// createWikidataClient({ wikimedia, cache }), createAppleMusicClient({ token, cache }), …
const cache = createPersistentCache(appStore);

// A user signs out: drop one module's entries.
cache.clear(['apple-music:']);

// Ticketmaster content also lives in the client's own memory. `reset()` empties that and
// calls `cache.clear(['ticketmaster:'])` on the cache the client was given.
declare const ticketmaster: { reset(): void }; // your createTicketmasterClient({ apiKey, cache })
ticketmaster.reset();
```

`reset()` on a Ticketmaster client removes all stored Ticketmaster content that client can reach:
its event index, package memo and search memo, and the cache. Of a cache of the client's own that
is every entry, of an injected one the `ticketmaster:` entries (other modules' entries stay, and
another Ticketmaster client on the same cache loses its copies too). A request in flight still
delivers its answer and, with an injected cache, stores it: call `reset()` while no read is
running. This adapter's `clear` returns at once and empties the store in the background.

How this adapter keeps the rule "a miss never answers a failure":

- A resolved `null` is stored like any value, so a remembered miss answers reads within its TTL
  without a request. Once the fetcher throws, `mayAnswer` refuses a `null` copy and the error
  surfaces.
- Every other shape of miss (an empty list, an all-zero series) is the module's to name. The
  adapter hands `staleIfError` the stored value as its third argument and obeys a `false`.
- `storedAt` is written with the value and read back from the store, so the age `staleIfError`
  sees is the true one after a restart too. An adapter that restarts the clock when it loads an
  entry would let a module's age bound be exceeded.
- `staleIfError` is asked on every read that a failure would be answered on. A module that passes
  `neverStale` for a `refresh` therefore gets its failure, whatever the store holds.
- A value with `shouldPersist() === false` stays in memory and does not replace the stored copy.

Notes for your own adapter:

- Values are JSON-serialisable, and callers treat them as read-only; you may hand every caller the
  same object.
- A persistent cache keeps provider data on a device, and this adapter does not delete an entry
  when its TTL ends: remove what you no longer need with `clear(prefixes)`. What each provider's
  documents say about storing its data is in the Terms section of the module's page. Ticketmaster's
  [API Terms of Use](https://developer.ticketmaster.com/support/terms-of-use/), for one, say not to
  "Cache or store any Event Content other than for reasonable periods in order to provide the
  service you are providing".
- `maxStaleMs` bounds what a failed fetch may be answered from. A module can narrow it per key with
  `staleIfError`; it cannot widen it.

## Logger

```ts
import type { Logger } from 'music-api-toolkit/core';

const logger: Logger = {
  debug: () => undefined,
  warn: (message, context) => console.warn(message, context),
};
```

`Logger` has two methods, `debug(message, context?)` and `warn(message, context?)`; `console`
satisfies it. The default in every module is `silentLogger`, which says nothing. The library logs
what it does not throw: a throttle it backed off from, a fallback it took, an optional read that
failed. Log lines carry redacted URLs only.

A logger never decides whether a read succeeds: every client calls yours behind a guard.
`safeLogger(logger?)` is that guard for a client of your own. It returns a `Logger` whose methods
swallow a throw, the rejection of an `async` method, a missing method and a getter that throws;
without an argument it returns `silentLogger`.

## User-Agent helper

```ts
import { assertUserAgent, createUserAgent } from 'music-api-toolkit/core';

const fromParts = createUserAgent({
  name: 'my-app',
  version: '1.0.0',
  contact: 'https://example.org/contact',
});
const checked = assertUserAgent('my-app/1.0.0 (https://example.org/contact)');
console.log(fromParts === checked); // true
```

`createUserAgent` takes `UserAgentParts` and builds `name/version (contact)`: `name` is a token of
letters, digits, `.`, `_` and `-`, `version` may also contain `+`. `assertUserAgent` returns the
trimmed string or throws `ConfigError` naming what is wrong. Further product tokens after the
contact are accepted. Rejected are: an empty string, a missing version or
contact, a contact that is neither an `http(s)` URL nor an e-mail address, non-ASCII or control
characters, a browser string (`Mozilla/…` or any `AppleWebKit/`, `Gecko/`, `Chrome/`, `Safari/`,
`Firefox/` token), and a bare HTTP-library default as the product (`okhttp`, `node`, `node-fetch`,
`undici`, `axios`, `curl`, `python-requests`, `Dalvik`, `CFNetwork`, `Darwin`). That list is a
selection of common defaults, not a complete one.

The provider documents behind it: the
[Wikimedia User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy)
asks for a User-Agent with the client's name and version and a contact (URL or e-mail address),
says that requests without one or with a generic one fail with HTTP 403, and says never to copy a
browser's User-Agent. The [MusicBrainz API documentation](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting)
gives the form `Application name/<version> ( contact-url-or-email )`. The helper checks the format
only; it cannot tell whether the contact is yours.

## Text helpers

- `foldName(value)`: the name-matching fold. NFD, combining marks removed, lower case, outer
  whitespace trimmed, so "Beyoncé" and "beyonce " compare equal. Not locale-aware on purpose.
  Inner whitespace and punctuation stay.
- `decodeHtmlEntities(text)`: numeric references (decimal and hex) and
  `&nbsp; &amp; &lt; &gt; &quot; &apos;`. `&nbsp;` becomes a plain space. Other named entities stay
  as written.

## Known limitations

- `Cache` decides whether to store from the value alone (`ttlFor`). A module that has to decide
  from something else throws an internal signal out of the fetcher and catches it around `wrap`.
- There is no public cancellation (`signal`) option in this release.
- The clocks of the limiters and of `sleep` cannot be injected.

## Unverified against the live API

Nothing in this module depends on the behaviour of a provider.

## Terms

The module calls no provider by itself. The limits and duties of each provider are on the page of
its module.

## Exports

Every name `music-api-toolkit/core` exports; the root entry `music-api-toolkit` exports the same.

### Errors

- `MusicApiError`: base class of every error the library throws on purpose; carries `provider`.
- `ConfigError`: invalid configuration, thrown when a factory or helper is called.
- `TimeoutError`: no complete answer within `timeoutMs`.
- `NetworkError`: `fetch` rejected, the body read failed or the answer is no response.
- `HttpError`: a non-ok status, with `status`, redacted `url`, `code`, `retryAfterMs`.
- `RateLimitError`: the `HttpError` for HTTP 429.
- `ParseError`: an ok status whose body is not JSON, with the redacted `url`.
- `MusicApiErrorOptions`: `{ provider?, cause? }`, the options of `MusicApiError` and `ConfigError`.
- `TimeoutErrorOptions`: adds `timeoutMs`.
- `NetworkErrorOptions`: adds `url` and `secrets`, used for redaction and never stored.
- `HttpErrorOptions`: adds `status`, `url`, `code`, `retryAfterMs`.
- `ParseErrorOptions`: adds `url` and `secrets`.

### Transport

- `resolveFetch`: the injected fetch or the platform one.
- `requestJson`: one GET, one attempt, parsed as JSON.
- `JsonRequest`: what `requestJson` takes: `provider`, `url`, `headers`, `timeoutMs`, `secrets`.
- `JsonResponse`: what it resolves with: `ok`, `status`, `headers`, `data`.
- `toHttpError`: the `HttpError` or `RateLimitError` for a non-ok response.
- `withTimeout`: runs a function under a deadline with an abort signal.
- `sleep`: resolves after the given milliseconds.
- `retry`: repeats a function as its `delay` decides.
- `RetryOptions`: `attempts` and the `delay` function of `retry`.
- `httpRetryDelay`: the standard `delay`, for 429, 500, 502, 503 and 504.
- `backoffDelay`: the exponential delay with jitter and cap.
- `BackoffOptions`: `baseMs`, `maxMs`, `jitterMs`, `random`.
- `retryAfterExceeds`: whether a `Retry-After` is above the cap.
- `parseRetryAfter`: a `Retry-After` header in milliseconds.
- `redactUrl`: origin and path of a URL.
- `redactText`: running text with URLs, query values and named secrets taken out.

### Limiters

- `createSemaphore`: at most N tasks at once, by priority.
- `Semaphore`: its type: `run`, `pause`.
- `createRateLimiter`: sliding window and minimum spacing, by priority.
- `RateLimiter`: its type: `acquire`, `pause`, `block`, `blockedUntil`.
- `RateLimiterOptions`: `maxPerWindow`, `windowMs`, `minSpacingMs`, `marginMs`.
- `mapWithConcurrency`: maps over a list with bounded concurrency, results in input order.

### Cache

- `Cache`: the caching contract: `wrap`, `peek`, `clear`.
- `CacheWrapOptions`: the options of `wrap`: `refresh`, `persist`, `shouldPersist`, `ttlFor`,
  `staleIfError`, `quotaBound`.
- `CachePeek`: what `peek` resolves with: `value`, `ageMs`.
- `neverStale`: the `staleIfError` that never lets a stored copy answer a failure.
- `StaleOnError`: `'never' | 'reads' | 'reads-and-refresh'`, the `staleOnError` setting of every
  caching client.
- `StaleAnswerEvent`: what an `onStale` callback is told: `key`, `ageMs`, `error`.
- `wrapWithStaleOnError`: `cache.wrap` under the `staleOnError` rule.
- `StaleOnErrorWrapOptions`: its options: `staleOnError`, `maxStaleMs`, `credentialed`, `isMiss`,
  `refuses`, `onStale`, and the wrap options but `staleIfError`.
- `resolveStaleOnError`: a config value checked against the three modes, with a fallback.
- `staleOnErrorCovers`: whether a mode lets an older copy answer a read with or without `refresh`.
- `createMemoryCache`: the in-memory implementation.
- `MemoryCacheOptions`: `maxEntries`, `maxStaleMs`.
- `resolveCache`: the cache for a client's `cache` option.

### Logger

- `Logger`: `debug` and `warn`.
- `silentLogger`: the default, says nothing.
- `safeLogger`: a logger behind a guard that never throws or rejects.

### Helpers

- `createUserAgent`: builds and validates `name/version (contact)`.
- `assertUserAgent`: validates a User-Agent string.
- `UserAgentParts`: `name`, `version`, `contact`.
- `foldName`: the name-matching fold.
- `decodeHtmlEntities`: decodes numeric references and six named entities.

### Constants

- `DEFAULT_TIMEOUT_MS`: `15000`, the default request budget.
- `MAX_TIMER_MS`: `2 ** 31 - 1`, the longest delay a platform timer takes.
- `DEFAULT_BACKOFF_MAX_MS`: `10000`, the default ceiling of a back-off delay.
- `DEFAULT_RATE_MARGIN_MS`: `5`, the default `marginMs` of a rate limiter.

### Platform types

- `FetchLike`: any fetch implementation.
- `FetchInitLike`: the part of `RequestInit` the library sends: `headers`, `signal`.
- `FetchResponseLike`: the part of `Response` the library reads.
- `ResponseHeadersLike`: the part of `Headers` the library reads: `get`.
- `PlatformAbortSignal`: the platform's `AbortSignal` type where one is declared, else
  `AbortSignalLike`.
- `AbortSignalLike`: the structural abort signal: `aborted`, `addEventListener`,
  `removeEventListener`.
