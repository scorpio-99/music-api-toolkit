# core

```ts
import { createMemoryCache, isHttpError, isRateLimitError } from 'music-api-toolkit';
```

The parts every provider module is built from: the typed errors and their guards, the `fetch`
abstraction, the timeout and back-off helpers, the limiters with their call-ordered queues, the
shared throttle and the stall breaker, the `Cache` contract with its in-memory default, the
`Logger` interface and the User-Agent helpers. You need this page when you

- catch and classify errors,
- plug in your own cache, `fetch` or logger,
- build a client for another provider on the same primitives.

The module has no state of its own, reads no environment variable and sends no header by itself.

Two entry points carry these names:

- The root entry `music-api-toolkit` re-exports what a caller of the provider clients names: the
  eight error classes and their eight guards, `Cache`, `CachePeek`, `CacheWrapOptions`,
  `createMemoryCache`, `MemoryCacheOptions`, `Logger`, the fetch types (`FetchLike`,
  `FetchInitLike`, `FetchResponseLike`, `ResponseHeadersLike`, `AbortSignalLike`), `StaleOnError`,
  `StaleAnswerEvent`, `RequestPriority`, `QueueTicket`, `createQueueTicket`, `StallBreakerOptions`,
  `ThrottleOptions`, `createUserAgent` and `UserAgentParts`.
- `music-api-toolkit/core` exports all of those and the building blocks for a client of your own
  (transport, limiters, throttle, stall breaker, the stale wrapper, the error option types and the
  constants). The building blocks that only `/core` exports may change in a minor release until
  1.0; the [Exports](#exports) section lists every name and where it comes from.

Contents:

- [Usage](#usage)
- [Errors](#errors)
- [Transport](#transport)
- [Limiters](#limiters)
- [The Cache contract](#the-cache-contract)
- [Logger](#logger)
- [User-Agent helper](#user-agent-helper)
- [Known limitations](#known-limitations)
- [Unverified against the live API](#unverified-against-the-live-api)
- [Terms](#terms)
- [Exports](#exports)

## Usage

Tell a provider failure from a bug with the guards:

```ts
import {
  isHttpError,
  isMusicApiError,
  isRateLimitError,
  isStalledError,
  isTimeoutError,
} from 'music-api-toolkit';

function describeFailure(error: unknown): string {
  if (isRateLimitError(error)) {
    return `throttled by ${error.provider ?? 'a provider'}, retry in ${error.retryAfterMs ?? '?'} ms`;
  }
  if (isHttpError(error)) return `HTTP ${error.status} from ${error.url}`;
  if (isTimeoutError(error)) {
    return error.queued ? 'not sent: it waited too long for its turn' : `no answer in ${error.timeoutMs} ms`;
  }
  if (isStalledError(error)) return `the host stalled; sent again in ${error.retryAfterMs} ms`;
  if (isMusicApiError(error)) return error.message;
  throw error; // a bug, not a provider failure
}
```

Hand a client a cache and a logger of your own:

```ts
import { createMemoryCache, createWikidataClient, createWikimediaClient } from 'music-api-toolkit';
import type { Logger } from 'music-api-toolkit';

const logger: Logger = {
  debug: () => undefined,
  warn: (message, context) => console.warn(message, context),
};
const cache = createMemoryCache({ maxEntries: 2000 });
const wikimedia = createWikimediaClient({
  userAgent: { name: 'my-app', version: '1.0.0', contact: 'https://example.org/contact' },
  logger,
});
const wikidata = createWikidataClient({ wikimedia, cache, logger });
```

## Errors

Every error the library throws on purpose extends `MusicApiError`. Each carries `provider`, the
module that raised it:

- for an HTTP, network or timeout error, the module that sent the request (`'wikimedia'` for every
  Wikimedia host, whichever module asked);
- for a `ParseError`, the module that judged the answer;
- for a `ConfigError`, the module being configured;
- absent for an error of a core helper called on its own.

| Class            | Extends         | Thrown when                                                                                  | Extra fields                              |
| ---------------- | --------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `MusicApiError`  | `Error`         | Base class; provider modules subclass it for their own cases                                 | `provider?`, `cause?`                     |
| `ConfigError`    | `MusicApiError` | A factory or a core creator gets an invalid configuration                                    |                                           |
| `TimeoutError`   | `MusicApiError` | No complete answer (headers and body) in time, or a request not sent within its `maxQueueMs` | `timeoutMs`, `queued`                     |
| `StalledError`   | `MusicApiError` | Not sent: the requests before it on the same lane stalled one after the other                | `retryAfterMs`                            |
| `NetworkError`   | `MusicApiError` | `fetch` rejected, the body read failed, or `fetch` resolved with something that is no answer |                                           |
| `HttpError`      | `MusicApiError` | A non-ok status the module does not treat as a stored miss                                   | `status`, `url`, `code?`, `retryAfterMs?` |
| `RateLimitError` | `HttpError`     | HTTP 429, and what a module reads the same way (a 503 throttle, a refusal during a pause)    | as `HttpError`                            |
| `ParseError`     | `MusicApiError` | An ok answer that is not JSON, or not the document the endpoint promises                     | `url`                                     |

Notes on the fields:

- `TimeoutError.queued` is `true` for a request that was never sent: it spent its `maxQueueMs`
  waiting for its turn. Such a timeout says nothing about the host.
- `StalledError.retryAfterMs` is what is left of the stall breaker's cool-down; its `cause` is the
  last of the failures that opened it (see [Stall breaker](#stall-breaker)).
- `HttpError.status` is the status received, or, for a request refused during a pause, the status
  the pause began with. `code` is the provider's own error code when the answer named one
  (`DIS1004`, `40403`, …). `retryAfterMs` comes from `Retry-After`, or is what is left of a pause in
  force.
- `url` on `HttpError` and `ParseError` is always redacted to origin and path (`redactUrl`): a query
  string can carry an API key, and it must not reach a log or a crash report.
- A `ParseError` is never cached: it says nothing about the resource.

### Guards

Test an error with the guards, not with `instanceof`:

| Guard                     | True for                                                                 |
| ------------------------- | ------------------------------------------------------------------------ |
| `isMusicApiError(value)`  | every error of this package                                              |
| `isConfigError(value)`    | `ConfigError`                                                            |
| `isHttpError(value, s?)`  | `HttpError` and every subclass; with `s`, only one whose `status` is `s` |
| `isRateLimitError(value)` | `RateLimitError` and its provider subclasses                             |
| `isTimeoutError(value)`   | `TimeoutError`, queued or not                                            |
| `isNetworkError(value)`   | `NetworkError`                                                           |
| `isParseError(value)`     | `ParseError`, whichever module judged the answer                         |
| `isStalledError(value)`   | `StalledError`                                                           |

Each provider module exports a guard for each of its own error classes (`isAppleMusicError`,
`isTicketmasterQuotaError`, `isWikimediaApiError`, …).

`instanceof` holds within one copy of the package only. The ESM and the CommonJS build are two
copies of every class: an app that loads the package both ways (an ES module app with a CommonJS
dependency that requires it, or a bundler that picks the `import` or the `require` condition per
call site) gets two `MusicApiError` classes, and `instanceof` against the other copy's class is
`false`. The guards read a mark every error of the package carries under
`Symbol.for('music-api-toolkit.error-kinds')`, which is the same in both copies. Within one format
all entry points share one copy, so an error thrown through `music-api-toolkit/ticketmaster`
passes `instanceof` against a class imported from `music-api-toolkit/core`.

### Error options and causes

Every constructor is `(message, options)`; the option types are exported from `/core`
(`MusicApiErrorOptions`, `TimeoutErrorOptions`, `StalledErrorOptions`, `NetworkErrorOptions`,
`HttpErrorOptions`, `ParseErrorOptions`). `NetworkErrorOptions` takes `url` and `secrets`,
`ParseErrorOptions` takes `secrets`: neither is stored on the error, they only tell the constructor
what to take out of the message and the cause.

`NetworkError` is built to be logged whatever the fetch implementation threw. Some implementations
put the full request URL, query string included, into the message or into fields of their error.
Its `cause` is therefore never the original object but a summary of it:

- an object becomes a new `Error` that carries the original's `name`, its `message`, a string or
  numeric `code`, and the same summary of the original's own `cause`, four levels deep. The texts
  go through `redactText`; no other field of the original (`url`, `request`, `stack`) is copied;
- a string stays a string, through `redactText`; any other primitive is kept as it is;
- a function, `null` and `undefined` leave no cause.

`ParseError` summarises its `cause` the same way, and `requestJson` also removes the piece of the
body a JSON parser quotes in its message. To test what failed, read `cause.name` and `cause.code`;
`instanceof` on the cause does not see the original class.

The `secrets` option names the tokens and keys a request carried in a header, which the URL cannot
name. Each is taken out of the message and of every level of the cause in the spellings
`redactText` knows (see [Redaction](#redaction)), with the limits stated there.

### Which error for which mistake

- An invalid factory configuration throws `ConfigError` when the factory is called. The core
  creators throw it too, for their options: `createMemoryCache`, `createSemaphore`,
  `createRateLimiter`, `createThrottle`, `createStallBreaker`, the options object of
  `createQueueDeadline`, the User-Agent helpers and `assertBaseUrl`. An option under an unknown
  name is a `ConfigError` as well.
- An invalid argument of a call (an id that is not an id, a limit out of range, an unknown
  priority, an unknown field in the options of a helper function) is the built-in `TypeError` or
  `RangeError`, not a `MusicApiError`. A numeric argument out of range is refused, never clamped.
- The one exception is a Ticketmaster page past the deep-paging cap: `TicketmasterDeepPagingError`
  from `music-api-toolkit/ticketmaster`, which extends `MusicApiError`. The call is refused before
  it is sent.

## Transport

The pieces of one request. A client of your own puts them together with the limiters below.

### `FetchLike` and the platform types

`FetchLike` is the structural type of any fetch: `(url, init?) => Promise<response>`, with
`FetchInitLike` (`headers`, `signal`), `FetchResponseLike` (`ok`, `status`, `headers`, `json()`,
`text()`) and `ResponseHeadersLike` (`get(name)`) for its parts. The platform `fetch`, a framework's
replacement and a test fake all satisfy it. Every request is a GET. The library reads a response
through `text()` only; the type still requires `json()`, so a hand-written fake declares both.

The published types never name the global `AbortSignal`. The signal in `FetchInitLike` and in
`withTimeout`'s `run` is `PlatformAbortSignal`: the platform's own `AbortSignal` type where your
project declares one (the DOM lib, `@types/node`, React Native's types), else the structural
`AbortSignalLike` (`aborted`, `addEventListener`, `removeEventListener`). The global `fetch` is
therefore assignable to `FetchLike` without a cast, and a hand-written fetch in a project without
platform types can type its `init.signal` as `AbortSignalLike`.

A client that takes a `fetch` option (Wikimedia, MusicBrainz, Apple Music, Ticketmaster) looks up
the platform `fetch` when its factory runs if you pass none, and throws `ConfigError` when there is
none. An injected `fetch` sees every request as sent: the Apple Music `Authorization` header and the
Ticketmaster URL with its API key included.

Redirects follow the platform default (`redirect: 'follow'`); there is no option to change it.
Whether a platform drops the `Authorization` header when a redirect leads to another origin is the
platform's behaviour, not this library's.

### `requestJson(fetch, request)`

One GET, one attempt, no limiter. It takes a `JsonRequest` and resolves with a `JsonResponse`.

- `JsonRequest`: `provider` (carried on every error), `url`, `headers` (sent as they are; the call
  adds none of its own), `timeoutMs` (default `DEFAULT_TIMEOUT_MS`, `15000`), `secrets` (the tokens
  and keys the request carries outside its URL, taken out of a thrown error).
- `JsonResponse`: `ok`, `status`, `headers`, `data`. On a non-ok status `data` is the parsed error
  body, or `undefined` when that is not JSON.
- It never throws for an HTTP status: the caller decides which statuses are stored misses and which
  are failures (`toHttpError`).
- It throws `TimeoutError` (the budget covers the request and the body read), `NetworkError` (the
  request or the body read failed, or `fetch` resolved with something that is no answer) or
  `ParseError` (an ok status whose body is not JSON).
- The response body is read whole. Only the timeout bounds how large or how slow it may be.

`toHttpError(request, response, code?)` is the error for a non-ok response: `RateLimitError` on
429, else `HttpError`, with `retryAfterMs` from `Retry-After` (left out when the header is missing,
unusable or its `get` throws), the redacted `url` and the provider's error `code` when you pass
one.

### Timeouts

- `withTimeout(timeoutMs, run, options?)` runs `run` with an abort signal and a deadline. At the
  deadline the signal aborts and the promise rejects with `TimeoutError`, whether or not `run`
  honours the signal; the timer is cleared as soon as `run` settles. A `run` that throws
  synchronously rejects. `options.provider` is carried on the error. A `timeoutMs` that is not a
  positive number rejects with `RangeError` and `run` is not called; a budget above
  `2 ** 31 - 1` ms (`Infinity` included) is cut to that, which is no deadline in practice.
- `DEFAULT_TIMEOUT_MS` is `15000`.
- `sleep(ms)` resolves after `ms`, however long: a delay above `2 ** 31 - 1` ms, the longest a
  platform timer takes, is waited out in parts. `NaN`, zero and a negative `ms` resolve on the next
  macrotask.

A timeout covers the request and the body read: a fetch resolves on the response headers, and a
body that drips in slowly is the stall that otherwise never ends. It does not cover the time a
request waits for its turn in a queue; that is `maxQueueMs` (see
[Queue tickets and deadlines](#queue-tickets-and-deadlines)).

### Back-off

- `backoffDelay(attempt, options?)` is
  `min(retryAfterMs ?? baseDelayMs * 2 ** attempt, maxDelayMs) + random() * jitterMs`, in ms.
  `attempt` is the 0-based index of the attempt that just failed. The options are `BackoffOptions`:
  `baseDelayMs` (default `500`), `maxDelayMs` (default `DEFAULT_BACKOFF_MAX_DELAY_MS`, `10000`, also
  the ceiling for a server-named pause), `jitterMs` (default `500`), `random` (default
  `Math.random`, a number in [0, 1) per call) and `retryAfterMs` (the server's pause, replacing the
  doubled delay). A bad `attempt` or option (`NaN`, negative, endless) is a `RangeError`, with two
  exceptions: a negative `retryAfterMs` counts as `0` and an endless one as `maxDelayMs`, and a
  `random` that answers anything outside [0, 1) adds no jitter.
- `retryAfterExceeds(retryAfterMs, maxDelayMs?)` is `true` when the server asked for a longer pause
  than `maxDelayMs` (default `DEFAULT_BACKOFF_MAX_DELAY_MS`).
- `parseRetryAfter(value, now?)` reads `Retry-After` in ms, from delta-seconds (fractions accepted)
  or an HTTP date; `undefined` when missing, unparsable, zero or negative. Of a header sent twice
  the first value counts. The result is finite (at most `Number.MAX_SAFE_INTEGER`) but otherwise
  not bounded: cap it before you sleep on it.

The cap bounds the wait; it does not make an early retry right. A request the server asked to hold
back for longer than `maxDelayMs` is not retried: a retry after the capped delay is one more request
the server has just said it will refuse. A client of your own checks `retryAfterExceeds` and throws
the error, with its `retryAfterMs`, instead.

### Redaction

- `redactUrl(url)` returns origin and path; query, fragment and credentials in the authority
  (`user:secret@host`) are dropped. It reads the input the way a fetch implementation does (leading
  whitespace ignored, `\` read as `/`, a missing scheme). The path is kept as it is: a secret must
  never be put there.
- `redactText(text, url?, secrets?)` returns running text (a foreign error message, a log detail)
  with what may be a secret taken out.

`redactText` removes, in this order:

- each value in `secrets`, as given, trimmed, percent-encoded (also with `+` for a space) and in
  base64 (standard and URL-safe alphabet, with and without padding). Values under four characters
  are skipped;
- with the request's `url`: each literal occurrence of that URL's query string, fragment, userinfo
  and parameter values of four characters or more;
- every URL in the text, cut down as `redactUrl` does, and a bare query string;
- what follows `Authorization:`, a `Bearer …` or `Basic …` credential of eight characters or more,
  and the value after a name such as `apikey=`, `api_key:`, `x-api-key:`, `access_token=`, `token=`,
  `secret=`, `password=`.

Its limits: a secret is found only in those spellings and under those names. Another letter case, a
value cut in two, a hash, or base64 as part of a longer encoded string are not recognised. Its cost:
text that merely resembles a credential (`token: expected`) loses the word after the name, and a
value of `url` that is also a word of the text goes wherever it stands. It is damage control for
messages the library does not write.

### `assertBaseUrl(value, options)`

The check behind the `baseUrl` option of the two clients that send a credential (Apple Music,
Ticketmaster). It returns the normalised URL or throws `ConfigError` carrying `options.provider`.

- Accepted: `https://host[:port][/path]` with a DNS host name or an IP literal, ASCII only (an
  international domain name in its `xn--` form).
- Refused: any other scheme; `http:` unless `allowLoopbackHttp` is `true` and the host is a loopback
  one (`localhost`, `127.0.0.0/8`, `[::1]`); userinfo (`user:pw@`); a query; a fragment; whitespace,
  control characters and `\`; a scheme-relative `//host`; an empty or malformed host; a port outside
  1–65535; a path with an empty, `.` or `..` segment or a broken `%` escape.
- Normalised: scheme and host in lower case, the scheme's default port dropped, trailing slashes
  dropped (`https://Proxy.example:443/api/` → `https://proxy.example/api`).
- `BaseUrlOptions`: `provider`, `field` (the option's name in the message, default `'baseUrl'`),
  `allowLoopbackHttp` (default `false`).

A `baseUrl` decides where the credential goes: every request of that client, with its token or
key, is sent to that host. Point it only at a host you control or trust with the credential.

## Limiters

Four words used on the module pages:

- a **lane** is one queue with its own concurrency limit (the Wikimedia client has one for the
  Action API and one for REST, for example);
- a **ticket** is the place in line of one call (see
  [Queue tickets and deadlines](#queue-tickets-and-deadlines));
- the **throttle** is the one pause every request of a client sits out after the server declined
  one (see [Throttle](#throttle));
- the **stall breaker** refuses requests for a short cool-down after requests in a row timed out or
  lost their connection (see [Stall breaker](#stall-breaker)).

`RequestPriority` is `'high' | 'normal' | 'low'`, the `priority` read option of every module that
has one: `'high'` for a read a person is waiting on, `'normal'` (the default) for bulk and fan-out
reads, `'low'` for background work. A freed turn goes to a waiter of the highest priority; within
one priority to the call that came first (its ticket), then first come first served. A priority
passed over for `DEFAULT_AGING_MS` (`10000`) gets the next turn. A running request is never
pre-empted. Any other value is a `TypeError`.

The core limiters take a numeric priority instead, inside a `QueuePlace`:

- `QueuePlace` is `{ priority?, ticket?, deadline? }`; a bare number is the same as
  `{ priority: number }`.
- `priority`: lower numbers are served first; default `0`; `NaN` or a non-number is a `RangeError`.
- `ticket`: the call the waiter belongs to; default none (a call of its own). Anything but a
  ticket from `createQueueTicket` is a `TypeError`.
- `deadline`: a `QueueDeadline`; default none (the waiter waits for as long as it takes).

### `createSemaphore(concurrency, options?)`

At most `concurrency` tasks at once, as a `Semaphore`; `createSemaphore(1)` is the serial gate. A
`concurrency` that is not a positive integer throws `ConfigError`.

- `run(task, place?)` runs `task` once a slot is free and releases the slot when it settles.
  Waiters are served by `place` as above. A slot freed by a task that carried a ticket is handed on
  one macrotask later, so the call that just got its answer can queue its next request in time to
  take it. With a `deadline`, a task that has not got its slot when the deadline is spent is taken
  out of the queue and rejects with the deadline's `TimeoutError` without running.
- `pause(ms)`: no slot is handed out for `ms` from now (the longer of this and a pause already in
  force); a task that arrives meanwhile queues even when a slot is free. Running tasks are not
  touched. Measured on a monotonic clock.
- `SemaphoreOptions`: `agingMs`, a positive number (default `DEFAULT_AGING_MS`) or `false` for
  strict priority (a lower priority then waits for as long as higher ones keep arriving).

Put it around the single request, not around a caller's loop: one logical call may fan out several
requests.

### `createRateLimiter(options)`

A `RateLimiter` from `RateLimiterOptions`:

| Option          | Default                      | Meaning                                                                         |
| --------------- | ---------------------------- | ------------------------------------------------------------------------------- |
| `maxPerWindow`  | none                         | At most this many dispatches inside any span of `windowMs`. A positive integer. |
| `windowMs`      | `1000`                       | Length of the sliding window. A positive number.                                |
| `minIntervalMs` | `0`                          | Minimum gap between two dispatches, start to start.                             |
| `marginMs`      | `DEFAULT_RATE_MARGIN_MS` (5) | Added to `windowMs` and to a positive `minIntervalMs` before either is measured |
| `agingMs`       | `DEFAULT_AGING_MS` (10000)   | As for the semaphore; `false` for strict priority.                              |

One of `maxPerWindow` and a positive `minIntervalMs` is required; a value outside its range, and an
option under another name, is a `ConfigError`.

The margin is what makes the budget hold on a real clock: a clock that counts whole milliseconds
reads a span up to a millisecond long or short, a timer may fire a millisecond early, and a request
leaves a moment after its turn was handed out. With the default, a window of 1,000 ms is measured as
1,005 ms and a spacing of 500 ms as 505 ms. `marginMs: 0` gives the bare arithmetic, which is right
only on a clock a test drives itself.

| Member                       | Behaviour                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------- |
| `acquire(place?)`            | Resolves when the caller may send one request; send at once. Rejects while blocked.         |
| `pause(ms)`                  | No dispatch for `ms` from now (the longer of this and a pause already in force).            |
| `block(untilEpochMs, error)` | Until then, every queued and every new `acquire` rejects with `error`: the budget is spent. |
| `blockedUntil()`             | The epoch milliseconds a block lasts until, or `0`.                                         |

`acquire` serves waiters by `place`; a waiter whose `deadline` is spent before its turn is taken out
and rejects with the deadline's `TimeoutError`. A `block` that ends before a block already in force
changes nothing: the longer block and its error stay.

Spacing is start to start: the limiter does not wait for a request to finish, so a stalled request
does not hold the turn behind it. Combine it with `createSemaphore(1)` where strictly serial
execution is wanted. Call `acquire` for real network requests only; a cache hit must never wait
there. Waits are measured on a monotonic clock, so a system clock set back does not stretch them.

### Queue tickets and deadlines

- `createQueueTicket()` returns a `QueueTicket`, the place in line of one logical call. Hand it to
  every request the call makes: within a priority, every queue of the package serves waiters by the
  call they belong to, in the order the calls were first seen by that queue, and only then by
  arrival. A call that sends its requests one after the other keeps its place for the second
  request instead of going to the back behind every call that started after it. A ticket carries
  no state and may be used with any number of clients. Every module's read options take one as
  `ticket`, so several reads can share a place in line.
- `createQueueDeadline(maxQueueMs, options?)` returns a `QueueDeadline`, a bound on the time one
  request may wait for its turn, counted from when it is created. Every queue the request passes
  (slots, rate budgets, a pause) is bounded by what is left; once it is spent the request is taken
  out of its queue and rejects with `error()`, a `TimeoutError` with `queued: true`, without being
  sent. `maxQueueMs` must be a positive number (`RangeError` otherwise); `Infinity` is no bound.
  `QueueDeadlineOptions`: `provider` (carried by the error) and `subject` (what was not sent, for
  the message; default `'request'`).
- `QueueDeadline` members: `maxQueueMs`, `remainingMs()` (monotonic: a change of the system clock
  neither extends nor shortens it) and `error()`.

The modules expose the bound as `maxQueueMs`: a client option of the clients that send requests
(Wikimedia, MusicBrainz, Apple Music, Ticketmaster; a positive number, or `false` for no bound, the
default) and a read option of every module (default: the client's).

### Throttle

`createThrottle(options?, context?)` returns a `Throttle`: one pause for every request of a client
after the server declined one (a 429, a throttling 503). The server's verdict is about the client,
so a request already queued must not go out inside the pause any more than the one that was
declined.

`ThrottleOptions` (the `throttle` option of the Wikimedia and MusicBrainz clients):

| Option        | Default                                  | Meaning                                                                        |
| ------------- | ---------------------------------------- | ------------------------------------------------------------------------------ |
| `baseDelayMs` | `DEFAULT_THROTTLE_BASE_DELAY_MS` (5000)  | The pause after a throttle answer without `Retry-After`; doubles per next one  |
| `maxDelayMs`  | `DEFAULT_THROTTLE_MAX_DELAY_MS` (60000)  | The ceiling of that doubling                                                   |
| `maxPauseMs`  | `DEFAULT_THROTTLE_MAX_PAUSE_MS` (300000) | The longest pause one answer starts, whatever its `Retry-After` says           |
| `maxWaitMs`   | `DEFAULT_THROTTLE_MAX_WAIT_MS` (10000)   | The longest a request waits for a pause; one that would wait longer is refused |

The doubling starts again at `baseDelayMs` after the first answer that is not a throttle. Answers to
requests that were already on the wire when a pause began belong to the same burst and do not double
it again. A later, shorter `Retry-After` never shortens a pause in force. The pause is measured on a
monotonic clock. A bad option is a `ConfigError`; `ThrottleContext` names the `provider` it carries
and the `field` the options were passed as (`throttle`), for the message.

`Throttle` members:

- `throttled(retryAfterMs?)`: a throttle answer; starts or extends the pause and returns the pause
  this answer asked for, bounded. Governed limiters hold their waiters for a pause they may sit out
  and reject them (through `turn`) for a longer one.
- `answered()`: any other answer.
- `remainingMs()`: what is left of the pause in force, `0` for none.
- `admit(refuse)`: throws `refuse(left)` when more than `maxWaitMs` of the pause is left; call it
  before queueing.
- `wait(refuse, place?)`: waits out the pause, measured again after every wake; rejects with
  `refuse(left)` past `maxWaitMs`, or with the deadline's `TimeoutError` when the pause would
  outlast the deadline of `place`.
- `turn(limiter, refuse, place?)`: `limiter.acquire(place)` for a limiter given to `govern`, with a
  block the throttle put on it waited out or refused like a pause.
- `govern(limiter)`: holds `limiter` back for every pause from now on.

`ThrottleRefusal` is `(remainingMs) => Error`, typically the module's `RateLimitError` carrying
`retryAfterMs`.

### Stall breaker

`createStallBreaker(options?, context?)` returns a `StallBreaker`. One request timing out costs its
caller the full timeout, and every request queued behind it costs its own caller the same again.
The breaker stops that: after `failures` stalls in a row it refuses with `StalledError`, sending
nothing, for `cooldownMs`, so what is queued fails at once; the next request after the cool-down is
sent, and if it stalls the breaker opens again at once.

- A stall is a request that was sent and timed out (`TimeoutError` without `queued`) or lost its
  connection (`NetworkError`). Any other outcome (an answer of any status, a body that does not
  parse) resets the count.
- `StallBreakerOptions` (the `stallBreaker` option of every client): `failures` (default
  `DEFAULT_STALL_FAILURES`, `2`, a positive integer) and `cooldownMs` (default
  `DEFAULT_STALL_COOLDOWN_MS`, `10000`, a positive number). `false` gives a breaker that never
  opens. A bad option is a `ConfigError` naming `stallBreaker.…`.
- `StallBreakerContext`: `provider` (carried by the errors) and `subject` (what stalled, for the
  message; default `'the host'`).
- Members: `check()` throws `StalledError` while the breaker is open (call it before queueing and
  again right before sending); `observe(send)` runs a request that goes out now and counts its
  outcome.

The trade-off: on a flaky link two timeouts in a row may open it while the host is fine, and reads
fail for the cool-down. Keep `cooldownMs` short, or switch it off.

### Putting them together

A client of your own, in the order the provider modules use: refuse early, wait for a slot, take a
paced turn that honours the throttle, send under the breaker, and tell the throttle what came back.

```ts
import {
  createRateLimiter,
  createSemaphore,
  createStallBreaker,
  createThrottle,
  RateLimitError,
  requestJson,
  toHttpError,
  type FetchLike,
  type QueueTicket,
} from 'music-api-toolkit/core';

const provider = 'example';
const slots = createSemaphore(2);
const pacer = createRateLimiter({ minIntervalMs: 500 });
const throttle = createThrottle({}, { provider, field: 'throttle' });
const breaker = createStallBreaker({}, { provider });
throttle.govern(pacer);

function refuse(remainingMs: number): Error {
  return new RateLimitError(`${provider}: not sent, every request is paused`, {
    provider,
    status: 429,
    url: 'https://api.example.org/',
    retryAfterMs: remainingMs,
  });
}

async function getJson(fetch: FetchLike, url: string, ticket?: QueueTicket): Promise<unknown> {
  breaker.check();
  throttle.admit(refuse);
  return slots.run(
    async () => {
      await throttle.turn(pacer, refuse, { ticket });
      breaker.check();
      const request = { provider, url };
      const response = await breaker.observe(() => requestJson(fetch, request));
      if (response.status === 429 || response.status === 503) {
        const error = toHttpError(request, response);
        throttle.throttled(error.retryAfterMs);
        throw error;
      }
      throttle.answered();
      if (!response.ok) throw toHttpError(request, response);
      return response.data;
    },
    { ticket },
  );
}
```

## The Cache contract

Every caching module (apple-music, wikidata, wikipedia, identity, ticketmaster) takes the same
`cache` option in its factory configuration. The Wikimedia and MusicBrainz clients store nothing and
have no such option.

| `cache` option | Result                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------- |
| omitted        | The client creates its own `createMemoryCache()` (see [The in-memory default](#the-in-memory-default)). |
| `false`        | Nothing is stored; concurrent identical calls still share one request.                                  |
| a `Cache`      | Your implementation. Several clients may share one: every key starts with its module prefix.            |

With `cache: false` no stored copy exists, so nothing can answer a failed read either; the
Ticketmaster client also keeps its own memory (search memo, event index) empty. Anything else than
these three is a `ConfigError` when the factory runs.

| Method                                | Returns                         |
| ------------------------------------- | ------------------------------- |
| `wrap(key, ttlMs, fetcher, options?)` | `Promise<T>`                    |
| `peek<T>(key)`                        | `Promise<CachePeek<T> \| null>` |
| `clear(prefixes?)`                    | `void`                          |

`wrap` answers the value stored under `key` while it is younger than `ttlMs` (or than
`ttlFor(value)`), else what `fetcher` resolves with, stored for that long. `options` are the
`CacheWrapOptions` below.

`Cache` is a policy, not a key-value store. An implementation must guarantee:

1. Within the TTL of a successful fetch (`ttlMs`, or `ttlFor(value)` when given), `wrap` answers
   from the store without calling `fetcher`.
2. Concurrent `wrap` calls for one key share one `fetcher` call. The in-flight entry is registered
   synchronously, before any `await`: with anything asynchronous in front of it, a burst for one
   key passes the check as a whole and sends one request each. The first caller's fetcher is the
   one that runs, and its storing options (`ttlFor`, `persist`, `shouldPersist`) decide how the
   value is stored; every caller gets that value. When the fetcher throws, the failure rule (4) is
   applied to each caller with that caller's own options. A fetcher must not `wrap` its own key: it
   would join itself and never settle.
3. A fetcher that throws stores nothing. A resolved `null` is stored: a stored miss.
4. The failure rule. When the fetcher throws, `wrap` resolves with a stored copy instead of
   rejecting if and only if all of these hold:
   - the copy is the kept one (see `persist`, `shouldPersist`), which may be older than its TTL,
     or, when no kept copy may answer, the fresh copy a `refresh` skipped. The kept copy comes
     first even when the skipped one is newer;
   - its value is neither `null` nor `undefined`: a stored miss never answers a failure;
   - `staleIfError(error, ageMs, value)`, when given, does not return `false`.

   Otherwise it rejects with the fetcher's error, unchanged. A failure is never turned into
   "nothing there". An implementation may go on answering from that copy for a short while without
   calling the fetcher. Every such read is still an answer to a failure: the three conditions are
   checked again with the read's own options, the copy's age at that moment and the error it first
   answered, and the fetcher runs when they no longer hold.

5. `refresh: true` skips a fresh entry and runs the fetcher. Stored copies are not cleared first:
   whether one may answer a failed refresh is decided by rule 4, that is by the caller's
   `staleIfError`. A request already in flight for the key is joined.

An implementation may also serve a stored copy younger than its TTL at once and revalidate it in the
background (see `quotaBound`); callers must not depend on that either way.

`peek` returns the stored copy without a TTL check, without fetching and without counting as a use:
the caller compares `ageMs`, the time since the value was stored, with its own TTL. It returns
`null` when nothing is stored. How long a copy past its TTL stays visible is the implementation's
matter: the in-memory default hides one older than its `maxStaleMs`. `clear(prefixes)` drops the
entries whose key starts with one of the prefixes; requests in flight stay joinable and still store
their result. `clear()` drops everything and detaches the requests in flight, which still answer
their callers but store nothing.

Values are JSON-serialisable and read-only. Every module deep-freezes a value when it stores it and
when it reads it back (`deepFreeze`), and hands every caller that frozen value as it is, never a
copy: callers that join one request, and every later read inside the TTL, share one object. Writing
to a result throws in strict-mode code; a caller that wants to change a result copies it first.
`deepFreeze(value)` freezes plain objects and arrays all the way down, leaves anything else (a
`Map`, a `Date`, a class instance) as it is, and returns `value`.

### Wrap options

`CacheWrapOptions<T>`:

- `refresh` (default `false`): the caller wants the network (rule 5).
- `persist` (default `true`): `false` keeps the key out of durable storage and gives it no stale
  fallback, for high-cardinality keys such as typed search terms. Use one setting per key.
- `shouldPersist` (default: always): return `false` for a valid answer that is not worth keeping
  (an empty assembled list). It is held for its TTL in the running process but does not replace the
  kept copy a later failure or a later process start would be answered from.
- `ttlFor` (default `ttlMs`): `(value) => ttlMs` for this value; a miss usually deserves a shorter
  life than a hit. A result that is not a positive finite number returns the value without storing
  it (an answer that must not be remembered); what was stored before stays.
- `staleIfError` (default: every error, any age the cache holds, any non-null value):
  `(error, ageMs, value) => boolean`, whether the stored copy `value`, stored `ageMs` ago, may
  answer this error. Return `false` for an error no old copy should hide (a rejected credential),
  for a copy too old, and for a value that means "nothing there" (an empty list, a zero series).
  Asked again on every read the copy would answer because of a failure. A predicate that throws
  counts as `false`.
- `quotaBound` (default `false`): the fetch spends a scarce shared budget (a daily quota). An
  implementation that revalidates in the background must pace that for this key.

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

`'reads-and-refresh'` is the mode for a reload that keeps showing what it had when the reload fails.
`refresh: true` always goes to the network first, in every mode; the mode only decides what a
failure turns into. Anything else than the three values is a `ConfigError`.

Whatever the mode, the rule has four fixed parts:

1. The copy is no older than the client's `ttl.maxStaleMs`, measured from when it was stored. `0`
   switches stale answers off like `'never'` does.
2. A stored miss never answers a failure: `null`, an empty list, an empty result, a zero series. A
   stored "nothing there" says nothing about the resource once the source cannot be asked.
3. Never after HTTP 401 or 403 from a provider that takes a credential (Apple Music, Ticketmaster):
   a rejected token or key must be seen. A Wikimedia host takes no credential, so there a 403 is a
   failure like any other. An invalid call argument (`TypeError`, `RangeError`) is never answered
   either.
4. Every answer from an older copy is signalled, so it can be told from a fresh one: the client's
   `onStale` callback, and in the identity bridge also `stale: true` in the result.

A read that joins an identical request already in flight shares its fetched value; when that request
fails, the joining read's own mode and `refresh` decide whether a copy answers it.

Each module keeps the default that fits its data:

| Module              | Default   | Signal                                                   | `ttl.maxStaleMs` default       |
| ------------------- | --------- | -------------------------------------------------------- | ------------------------------ |
| apple-music         | `'never'` | `onStale(StaleAnswerEvent)`                              | 24 hours                       |
| wikidata, wikipedia | `'never'` | `onStale(StaleAnswerEvent)`                              | 30 days                        |
| identity            | `'reads'` | `onStale`, and `stale: true`, `staleAgeMs` in the result | 30 days                        |
| ticketmaster        | `'reads'` | `onStale(StaleAnswerEvent)`                              | 24 hours, which is the ceiling |

The Wikidata client also takes `staleOnError` per read, in place of its own. The identity bridge
reads every part it builds a result from with `'never'`, whatever the Wikidata client is set to.
musicbrainz and wikimedia do not cache and have no such setting.

`StaleAnswerEvent` is what `onStale` is told:

- `provider`: the module that answered (`'apple-music'`, `'wikidata'`, `'wikipedia'`,
  `'identity'`, `'ticketmaster'`);
- `kind`: the kind of read the copy answered (`'sitelinks'`, `'biography'`, …). An open list: each
  module names its kinds where it documents `onStale`, and a release may add one;
- `key`: the cache key of the copy; its shape is internal;
- `ageMs`: the copy's age, at most the client's `ttl.maxStaleMs`;
- `error`: the failure the copy answered, what the call would have rejected with.

A callback that throws or rejects never fails the read. Each caller answered from a copy is reported
through its own `onStale`, once. `key` never carries a secret, but it can carry what a user typed or
where they are (see [Keys](#keys)): do not log it verbatim.

With an injected cache the setting relies on that cache keeping the contract above: it asks
`staleIfError` before it answers a failure, on every such read, and for `'reads-and-refresh'` it
answers a failed refresh from the copy the refresh skipped.

For a module of your own, `wrapWithStaleOnError(cache, key, ttlMs, fetcher, options)` is
`cache.wrap` under this rule. `StaleOnErrorWrapOptions` are the wrap options except `staleIfError`,
plus:

- `staleOnError` and `maxStaleMs` (required): the read's mode and the oldest copy that may answer,
  in ms since it was stored; `0` = none;
- `provider` and `kind` (required): copied into the `StaleAnswerEvent`;
- `credentialed`: `true` for a provider that takes a credential, so a 401 or 403 is never answered
  from a copy;
- `isMiss`: names the values that say "nothing there" beyond `null` and `undefined`;
- `refuses`: failures no copy may answer, beyond the ones refused already; its second argument is
  the age of the copy in ms at that moment;
- `onStale`: told about every answer from an older copy, before the read resolves.

### Keys

Keys are opaque strings of the shape `<module>:<scope>:v1:…`. Each carries everything its answer
depends on (storefront, language, option values) behind the module prefix:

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

A key can contain user input and location:

- Apple Music search keys carry the typed term. They are passed with `persist: false`; a custom
  cache that ignores that flag writes the term to durable storage.
- Ticketmaster keys of a `near` query carry the position rounded to two decimals (about 1.1 km of
  latitude), and its per-name entries carry a folded artist name; both are passed with
  `persist: true`.
- The identity bridge's name-match key carries the Apple Music artist id and a folded artist name.

A persistent cache therefore holds user input. Keep that in mind for your privacy notice, and do
not log keys or `StaleAnswerEvent.key` verbatim.

### The in-memory default

`createMemoryCache(options?)` holds entries for one process, with no persistence. Each call returns
an independent cache.

| Option       | Default                                   | Meaning                                                        |
| ------------ | ----------------------------------------- | -------------------------------------------------------------- |
| `maxEntries` | `500`                                     | Entry cap; the least recently used goes first. `0` stores none |
| `maxBytes`   | `DEFAULT_MEMORY_CACHE_MAX_BYTES` (16 MiB) | Size cap over all entries, in characters of the values' JSON   |
| `maxStaleMs` | 30 days                                   | The oldest kept copy that may still answer a failed fetch      |

- `maxEntries`: with `0` nothing is stored and only the de-duplication of requests in flight
  remains. A non-negative integer.
- `maxBytes`: measured once per value, when it is stored (`JSON.stringify`); about bytes for ASCII
  data, while the objects themselves take two to three times as much of the heap. The least
  recently used entries go first. A single value larger than the cap is answered but not stored,
  and the key's older copies are dropped with it; a value that cannot be serialised is answered and
  not stored. A non-negative integer.
- `maxStaleMs`: measured from the moment a copy was stored, the same age `staleIfError` and `peek`
  report. What a key gets past its expiry is therefore `maxStaleMs` minus its TTL, so a value at or
  below the longest TTL in use leaves those keys with no stale answer. `0` switches stale answers
  off, except that a failed `refresh` may still be answered by the copy inside its TTL it skipped
  (`staleIfError: neverStale` rules that out); `Infinity` is allowed.

An option under another name, `null`, or a value outside its range is a `ConfigError`.

Entries that can answer nothing any more (past their TTL and older than `maxStaleMs`) are dropped.
The sweep runs at most once a minute, on a read or a write of the cache; no timer runs for it, so an
idle cache keeps such entries until its next use.

A copy that answered a failure is served for up to five minutes (or the key's TTL, when that is
shorter) without asking again, so re-reads during an outage do not re-run every fetcher. Each of
those reads is checked against rule 4 again, and a read with `refresh` always runs the fetcher.

The cache a client creates for itself uses the default `maxEntries` and `maxBytes`. Its
`maxStaleMs` is the module's `ttl.maxStaleMs` in apple-music, wikipedia, identity and ticketmaster
(24 hours for Apple Music and Ticketmaster, 30 days for the others by default), and the memory
default of 30 days in wikidata.

### A persistent cache over your app's store

The adapter below implements the contract over any asynchronous string store: React Native's
AsyncStorage, a table, one file per key. It maps the library's keys to storage keys
(`encodeURIComponent` behind a namespace), which keeps them safe for a file system and keeps prefix
deletion working, because the encoding of a prefix is a prefix of the encoding.

It deletes what can answer nothing any more: an entry past both its expiry and its stale window
(`storedAt + maxStaleMs`) is removed when a read finds it, and `sweep()` removes every such entry in
one pass. Entries it holds in memory only (`persist: false`, `shouldPersist() === false`) have no
stale window: `sweep()` drops them at their expiry. Nothing else does, so call it now and again in a
long-running process.

```ts
import type { Cache, CachePeek, CacheWrapOptions } from 'music-api-toolkit';

/** What your store has to offer. */
export interface KeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}

export interface PersistentCacheOptions {
  /** Prepended to every storage key, so the cache can share a store with other data. */
  namespace?: string | undefined;
  /** The oldest stored copy that may still answer a failed fetch; an entry past its expiry and
   *  older than this is deleted. Default 30 days. */
  maxStaleMs?: number | undefined;
}

export interface PersistentCache extends Cache {
  /** Deletes every stored entry past its expiry and older than `maxStaleMs`, and resolves with
   *  their count. Entries held in memory only are dropped at their expiry, uncounted. */
  sweep(): Promise<number>;
}

interface StoredEntry {
  value: unknown;
  storedAt: number;
  expiresAt: number;
}

/** What the one fetcher call came to, before any caller's own options are applied. */
type Outcome =
  | { value: unknown; cached: boolean }
  | { error: unknown; stored: StoredEntry | null; fresh: StoredEntry | null };

interface Flight {
  promise: Promise<Outcome>;
  detached: boolean;
}

export function createPersistentCache(
  store: KeyValueStore,
  options?: PersistentCacheOptions,
): PersistentCache {
  const namespace = options?.namespace ?? 'music-api-toolkit/';
  const maxStaleMs = options?.maxStaleMs ?? 30 * 24 * 60 * 60 * 1000;
  const flights = new Map<string, Flight>();
  /** Entries that must not reach the store: `persist: false` and `shouldPersist() === false`. */
  const memory = new Map<string, StoredEntry>();

  function storageKey(key: string): string {
    return namespace + encodeURIComponent(key);
  }

  /** Past its expiry and past the stale window: no read can be answered from it. */
  function isDead(entry: StoredEntry, now: number): boolean {
    return entry.expiresAt <= now && now - entry.storedAt > maxStaleMs;
  }

  async function readRaw(storedKey: string): Promise<StoredEntry | null> {
    try {
      const raw = await store.getItem(storedKey);
      return raw === null ? null : (JSON.parse(raw) as StoredEntry);
    } catch {
      return null; // an unreadable entry is a missing entry
    }
  }

  async function readStored(key: string): Promise<StoredEntry | null> {
    const entry = await readRaw(storageKey(key));
    if (entry === null || !isDead(entry, Date.now())) return entry;
    await store.removeItem(storageKey(key)).catch(() => undefined);
    return null;
  }

  /** The failure rule of the contract (rule 4), for one stored copy. */
  function mayAnswer<T>(
    copy: StoredEntry,
    error: unknown,
    wrapOptions: CacheWrapOptions<T> | undefined,
  ): boolean {
    // A stored miss says nothing once the source cannot be asked. JSON drops a stored
    // `undefined`, so it comes back as a missing field: both are tested.
    if (copy.value === null || copy.value === undefined) return false;
    const now = Date.now();
    if (isDead(copy, now)) return false;
    if (wrapOptions?.staleIfError === undefined) return true;
    try {
      // The age since the copy was STORED, read from the store: it survives a restart.
      return wrapOptions.staleIfError(error, now - copy.storedAt, copy.value as T) !== false;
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
  ): Promise<Outcome> {
    try {
      const persisted = wrapOptions?.persist !== false;
      const held = memory.get(key);
      const stored = persisted ? await readStored(key) : null;
      const newest =
        held !== undefined && (stored === null || held.storedAt >= stored.storedAt) ? held : stored;
      const fresh = newest !== null && newest.expiresAt > Date.now() ? newest : null;
      if (fresh !== null && wrapOptions?.refresh !== true) {
        return { value: fresh.value, cached: true };
      }

      let value: T;
      try {
        value = await fetcher();
      } catch (error) {
        // After a full clear no copy may answer.
        return flight.detached ? { error, stored: null, fresh: null } : { error, stored, fresh };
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
      return { value, cached: false };
    } finally {
      if (flights.get(key) === flight) flights.delete(key);
    }
  }

  async function wrap<T>(
    key: string,
    ttlMs: number,
    fetcher: () => Promise<T>,
    wrapOptions?: CacheWrapOptions<T>,
  ): Promise<T> {
    const refresh = wrapOptions?.refresh === true;
    let flight = flights.get(key);
    if (flight === undefined) {
      // Registered before the first await: the store is read INSIDE the flight.
      let settle!: (outcome: Promise<Outcome>) => void;
      const promise = new Promise<Outcome>((resolve) => {
        settle = resolve;
      });
      flight = { promise, detached: false };
      flights.set(key, flight);
      settle(load(flight, key, ttlMs, fetcher, wrapOptions));
    }
    // Callers share the outcome, not the answer: each applies its OWN options to it (rule 2).
    const outcome = await flight.promise;
    if (!('error' in outcome)) {
      // A refresh that joined a read the store answered has not had its request yet.
      if (refresh && outcome.cached) return wrap(key, ttlMs, fetcher, wrapOptions);
      return outcome.value as T;
    }
    const { error, stored, fresh } = outcome;
    // A plain read that joined a refresh is still answered within the TTL (rule 1).
    if (!refresh && fresh !== null && fresh.expiresAt > Date.now()) return fresh.value as T;
    // The kept copy first, which may be past its TTL; then the fresh copy a refresh skipped,
    // the only one a key outside the store has.
    for (const copy of [stored, fresh]) {
      if (copy !== null && mayAnswer(copy, error, wrapOptions)) return copy.value as T;
    }
    throw error;
  }

  async function peek<T>(key: string): Promise<CachePeek<T> | null> {
    const held = memory.get(key);
    const stored = await readStored(key);
    const newest =
      held !== undefined && (stored === null || held.storedAt >= stored.storedAt) ? held : stored;
    return newest === null ? null : { value: newest.value as T, ageMs: Date.now() - newest.storedAt };
  }

  async function ownKeys(prefixes: readonly string[]): Promise<string[]> {
    const wanted = prefixes.map((prefix) => storageKey(prefix));
    const keys = await store.getAllKeys();
    return keys.filter((key) => wanted.some((prefix) => key.startsWith(prefix)));
  }

  async function removeStored(prefixes: readonly string[]): Promise<void> {
    const keys = await ownKeys(prefixes);
    await Promise.all(keys.map((key) => store.removeItem(key)));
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

  async function sweep(): Promise<number> {
    const now = Date.now();
    let removed = 0;
    for (const key of await ownKeys([''])) {
      const entry = await readRaw(key);
      if (entry !== null && isDead(entry, now)) {
        await store.removeItem(key);
        removed++;
      }
    }
    for (const [key, entry] of memory) {
      // No failure is answered from these past their expiry, and nothing else bounds the map.
      if (entry.expiresAt <= now) memory.delete(key);
    }
    return removed;
  }

  return { wrap, peek, clear, sweep };
}
```

Use it for one client or for all of them:

```ts
import { createTicketmasterClient, type Cache } from 'music-api-toolkit';

interface KeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}
declare function createPersistentCache(
  store: KeyValueStore,
  options?: { namespace?: string; maxStaleMs?: number },
): Cache & { sweep(): Promise<number> };
declare const appStore: KeyValueStore;

// Pass `cache` to any caching client: createWikidataClient({ wikimedia, cache }),
// createAppleMusicClient({ token, cache }), …
const cache = createPersistentCache(appStore);

// Event Content in a namespace of its own, deleted once it is a day past its expiry.
const eventCache = createPersistentCache(appStore, {
  namespace: 'music-api-toolkit-events/',
  maxStaleMs: 24 * 60 * 60 * 1000,
});
const ticketmaster = createTicketmasterClient({ apiKey: 'YOUR_TICKETMASTER_API_KEY', cache: eventCache });

// At start-up, and then now and again: delete what can answer nothing any more.
await Promise.all([cache.sweep(), eventCache.sweep()]);

// A user signs out: drop one module's entries.
cache.clear(['apple-music:']);

// The provider asks for its content to be removed: `reset()` empties the client's own memory
// and calls `eventCache.clear(['ticketmaster:'])`.
ticketmaster.reset();
```

How this adapter keeps the rule "a stored miss never answers a failure":

- A resolved `null` is stored like any value, so a stored miss answers reads within its TTL without
  a request. Once the fetcher throws, `mayAnswer` refuses a `null` copy and the error is thrown.
- Every other shape of miss (an empty list, an all-zero series) is the module's to name. The adapter
  hands `staleIfError` the stored value as its third argument and obeys a `false`.
- `storedAt` is written with the value and read back from the store, so the age `staleIfError` sees
  is the true one after a restart too. An adapter that restarts the clock when it loads an entry
  would let a module's age bound be exceeded.
- `staleIfError` is asked on every read that a failure would be answered on. A module that passes
  `neverStale` for a `refresh` therefore gets its failure, whatever the store holds.
- A value with `shouldPersist() === false` stays in memory and does not replace the stored copy.

Notes for your own adapter:

- Values are JSON-serialisable, and the modules freeze what they read back; you may hand every
  caller the same object.
- `clear` returns before the store is empty and does not report a failed delete: it is synchronous
  by contract, and this adapter empties the store in the background, dropping errors. A request in
  flight with a prefix clear still stores its answer afterwards. Check the store, or call `sweep()`,
  where it matters that the data is gone.
- A persistent cache keeps provider data on a device. What each provider's documents say about
  storing its data is in the Terms section of the module's page. A Ticketmaster client refuses a
  `ttl` above 24 hours for Event Content, but that ceiling bounds what answers a read, not what
  stays on disk; an adapter decides what it deletes and when (see
  [ticketmaster.md](ticketmaster.md#caching)).
- `maxStaleMs` bounds what a failed fetch may be answered from. A module can narrow it per key with
  `staleIfError`; it cannot widen it.

## Logger

```ts
import type { Logger } from 'music-api-toolkit';

const logger: Logger = {
  debug: () => undefined,
  warn: (message, context) => console.warn(message, context),
};
```

`Logger` has two methods; `console` satisfies it:

- `debug(message, context?)`: routine detail (a stored answer used, an answer not stored, a request
  skipped);
- `warn(message, context?)`: something you may want to act on (a throttle pause, a fallback taken,
  an answer of an unexpected shape that was dropped).

The default in every module says nothing. The library logs what it does not throw. Messages carry no
secret and redacted URLs only; `context` holds small JSON-friendly values. A logger never decides
whether a read succeeds: every client calls yours behind a guard, so a method that throws, an
`async` one whose promise rejects, a missing method and a getter that throws all end in nothing and
never in an unhandled rejection. The same guard protects every other callback you hand a client
(`onStale`, `onQuota`, …).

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

`createUserAgent(parts, provider?)` takes `UserAgentParts` and builds `name/version (contact)`:

- `name`: a token of letters, digits, `.`, `_` and `-`;
- `version`: the same, plus `+`;
- `contact`: an `https://` or `http://` URL or an e-mail address, without parentheses.

`assertUserAgent(value, provider?)` returns the trimmed string or throws `ConfigError` naming what
is wrong; with `provider`, the error carries it and its message starts with it. Further product
tokens after the contact are accepted. Rejected are: an empty string, a missing version or contact,
a contact that is neither an `http(s)` URL nor an e-mail address, non-ASCII or control characters, a
browser string (`Mozilla/…` or any `AppleWebKit/`, `Gecko/`, `Chrome/`, `Safari/`, `Firefox/`
token), and a bare HTTP-library default as the product (`okhttp`, `node`, `node-fetch`, `undici`,
`axios`, `curl`, `python-requests`, `Dalvik`, `CFNetwork`, `Darwin`). That list is a selection of
common defaults, not a complete one.

The helper checks the format only; it cannot tell whether the contact is yours. The contact is your
own data: it is sent with every Wikimedia and MusicBrainz request, and in an app or a web page it is
readable by anyone who opens the bundle. Use a role address or a project URL rather than a personal
one.

The provider documents behind it are summarised under [Terms](#terms).

## Known limitations

- `Cache` decides whether to store from the value alone (`ttlFor`). A module that has to decide from
  something else throws an internal signal out of the fetcher and catches it around `wrap`.
- The in-memory default and the adapter above measure an entry's age with the system clock. After a
  clock set back, an entry stored before the change stays fresh for its TTL plus the size of the
  jump, in the adapter across a restart too. `refresh: true` replaces it, `clear()` drops it.
- There is no public cancellation (`signal`) option.
- There is no redirect option, and no bound on the size of a response body beyond the timeout.
- The clocks of the limiters, the throttle, the stall breaker and `sleep` cannot be injected.
- A Ticketmaster client's `reset()` returns before an injected cache has finished deleting, and a
  request in flight still stores its answer afterwards.

## Unverified against the live API

Nothing in this module calls a provider, and no statement on this page depends on one. The
provider statements behind the helpers are on the page of each module.

## Terms

As read on 2026-12-09 from the documents linked below. This is a summary, not legal advice, and
nothing here says that a particular use is permitted.

The module calls no provider by itself. The limits and duties of each provider are on the page of
its module. Two rules shape the helpers on this page:

- The
  [Wikimedia User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy)
  requires a User-Agent with the client's name and version and a contact (URL or e-mail address);
  requests without one, or with a generic one, fail with HTTP 403; never copy a browser's
  User-Agent.
- The [MusicBrainz API documentation](https://musicbrainz.org/doc/MusicBrainz_API) asks for the form
  `Application name/<version> ( contact-url-or-email )`.

For the persistent cache: Ticketmaster's
[API Terms of Use](https://developer.ticketmaster.com/support/terms-of-use/) (last updated
2023-06-27) say not to "Cache or store any Event Content other than for reasonable periods in order
to provide the service you are providing", and to remove Event Content within 24 hours when its
owner asks.

This library is unofficial: it is not affiliated with, endorsed or sponsored by the Wikimedia
Foundation, the MetaBrainz Foundation or Ticketmaster / Live Nation. Wikipedia, Wikidata,
MusicBrainz and Ticketmaster are trademarks of their respective owners. Other names are trademarks
of their respective owners.

## Exports

Every name `music-api-toolkit/core` exports. The names marked "root" are also exported from the
root entry `music-api-toolkit`; the others are building blocks that only `/core` exports and that
may change in a minor release until 1.0.

### Errors

- `MusicApiError`: root. Base class of every error the library throws on purpose; carries
  `provider`.
- `ConfigError`: root. Invalid configuration, thrown when a factory or core creator is called.
- `TimeoutError`: root. No complete answer within `timeoutMs`, or not sent within `maxQueueMs`
  (`queued`).
- `StalledError`: root. Not sent while a stall breaker is open; carries `retryAfterMs`.
- `NetworkError`: root. `fetch` rejected, the body read failed or the answer is no response.
- `HttpError`: root. A non-ok status, with `status`, redacted `url`, `code`, `retryAfterMs`.
- `RateLimitError`: root. The `HttpError` for a throttle answer or a refusal during a pause.
- `ParseError`: root. An ok answer that is not JSON or not the promised document, with the redacted
  `url`.
- `isMusicApiError`: root. Guard for any error of this package, from the ESM or the CommonJS copy.
- `isConfigError`: root. Guard for `ConfigError`.
- `isHttpError`: root. Guard for `HttpError` and its subclasses; with a `status`, only that status.
- `isRateLimitError`: root. Guard for `RateLimitError` and its subclasses.
- `isTimeoutError`: root. Guard for `TimeoutError`, queued or not.
- `isNetworkError`: root. Guard for `NetworkError`.
- `isParseError`: root. Guard for `ParseError`.
- `isStalledError`: root. Guard for `StalledError`.
- `MusicApiErrorOptions`: `{ provider?, cause? }`, the options of `MusicApiError` and `ConfigError`.
- `TimeoutErrorOptions`: adds `timeoutMs` and `queued`.
- `StalledErrorOptions`: adds `retryAfterMs`.
- `NetworkErrorOptions`: adds `url` and `secrets`, used for redaction and never stored.
- `HttpErrorOptions`: adds `status`, `url`, `code`, `retryAfterMs`.
- `ParseErrorOptions`: adds `url` and `secrets`.

### Transport

- `requestJson`: one GET, one attempt, parsed as JSON.
- `JsonRequest`: what `requestJson` takes: `provider`, `url`, `headers`, `timeoutMs`, `secrets`.
- `JsonResponse`: what it resolves with: `ok`, `status`, `headers`, `data`.
- `toHttpError`: the `HttpError` or `RateLimitError` for a non-ok response.
- `withTimeout`: runs a function under a deadline with an abort signal.
- `sleep`: resolves after the given milliseconds.
- `backoffDelay`: the exponential delay with jitter and cap.
- `BackoffOptions`: `baseDelayMs`, `maxDelayMs`, `jitterMs`, `random`, `retryAfterMs`.
- `retryAfterExceeds`: whether a `Retry-After` is above the cap.
- `parseRetryAfter`: a `Retry-After` header in milliseconds.
- `redactUrl`: origin and path of a URL.
- `redactText`: running text with URLs, query values and named secrets taken out.
- `assertBaseUrl`: checks and normalises the `baseUrl` of a client that sends a credential.
- `BaseUrlOptions`: `provider`, `field`, `allowLoopbackHttp`.

### Limiters

- `RequestPriority`: root. `'high' | 'normal' | 'low'`, the `priority` read option of the modules.
- `createSemaphore`: at most N tasks at once, by place in line.
- `Semaphore`: its type: `run`, `pause`.
- `SemaphoreOptions`: `agingMs`.
- `createRateLimiter`: sliding window and minimum spacing, by place in line.
- `RateLimiter`: its type: `acquire`, `pause`, `block`, `blockedUntil`.
- `RateLimiterOptions`: `maxPerWindow`, `windowMs`, `minIntervalMs`, `marginMs`, `agingMs`.
- `createQueueTicket`: root. The place in line of one logical call.
- `QueueTicket`: root. Its type.
- `createQueueDeadline`: a bound on the time one request may wait for its turn.
- `QueueDeadline`: its type: `maxQueueMs`, `remainingMs`, `error`.
- `QueueDeadlineOptions`: `provider`, `subject`.
- `QueuePlace`: `priority`, `ticket`, `deadline`: where a waiter stands.
- `createThrottle`: the one pause for every request of a client after a throttle answer.
- `Throttle`: its type: `throttled`, `answered`, `remainingMs`, `admit`, `wait`, `turn`, `govern`.
- `ThrottleOptions`: root. `baseDelayMs`, `maxDelayMs`, `maxPauseMs`, `maxWaitMs`.
- `ThrottleContext`: `provider`, `field`, for the messages.
- `ThrottleRefusal`: `(remainingMs) => Error`, the refusal of a request a pause keeps back.
- `createStallBreaker`: refuses for a cool-down after stalls in a row.
- `StallBreaker`: its type: `check`, `observe`.
- `StallBreakerOptions`: root. `failures`, `cooldownMs`.
- `StallBreakerContext`: `provider`, `subject`, for the messages.

### Cache

- `Cache`: root. The caching contract: `wrap`, `peek`, `clear`.
- `CacheWrapOptions`: root. The options of `wrap`: `refresh`, `persist`, `shouldPersist`, `ttlFor`,
  `staleIfError`, `quotaBound`.
- `CachePeek`: root. What `peek` resolves with: `value`, `ageMs`.
- `createMemoryCache`: root. The in-memory implementation.
- `MemoryCacheOptions`: root. `maxEntries`, `maxBytes`, `maxStaleMs`.
- `neverStale`: the `staleIfError` that never lets a stored copy answer a failure.
- `deepFreeze`: freezes plain objects and arrays all the way down; the rule for cached results.
- `StaleOnError`: root. `'never' | 'reads' | 'reads-and-refresh'`, the `staleOnError` setting of
  every caching client.
- `StaleAnswerEvent`: root. What an `onStale` callback is told: `provider`, `kind`, `key`, `ageMs`,
  `error`.
- `wrapWithStaleOnError`: `cache.wrap` under the `staleOnError` rule.
- `StaleOnErrorWrapOptions`: its options: `staleOnError`, `maxStaleMs`, `provider`, `kind`,
  `credentialed`, `isMiss`, `refuses`, `onStale`, and the wrap options but `staleIfError`.

### Logger

- `Logger`: root. `debug` and `warn`.

### Helpers

- `createUserAgent`: root. Builds and validates `name/version (contact)`.
- `assertUserAgent`: validates a User-Agent string.
- `UserAgentParts`: root. `name`, `version`, `contact`.

### Constants

- `DEFAULT_TIMEOUT_MS`: `15000`, the default request budget.
- `DEFAULT_BACKOFF_MAX_DELAY_MS`: `10000`, the default ceiling of a back-off delay.
- `DEFAULT_RATE_MARGIN_MS`: `5`, the default `marginMs` of a rate limiter.
- `DEFAULT_AGING_MS`: `10000`, how long a passed-over priority waits before it gets the next turn.
- `DEFAULT_MEMORY_CACHE_MAX_BYTES`: `16777216` (16 MiB), the default `maxBytes` of the memory cache.
- `DEFAULT_THROTTLE_BASE_DELAY_MS`: `5000`, the default `baseDelayMs` of a throttle.
- `DEFAULT_THROTTLE_MAX_DELAY_MS`: `60000`, the default `maxDelayMs`.
- `DEFAULT_THROTTLE_MAX_PAUSE_MS`: `300000`, the default `maxPauseMs`.
- `DEFAULT_THROTTLE_MAX_WAIT_MS`: `10000`, the default `maxWaitMs`.
- `DEFAULT_STALL_FAILURES`: `2`, the default `failures` of a stall breaker.
- `DEFAULT_STALL_COOLDOWN_MS`: `10000`, the default `cooldownMs`.

### Platform types

- `FetchLike`: root. Any fetch implementation.
- `FetchInitLike`: root. The part of `RequestInit` the library sends: `headers`, `signal`.
- `FetchResponseLike`: root. The part of `Response` the library reads.
- `ResponseHeadersLike`: root. The part of `Headers` the library reads: `get`.
- `PlatformAbortSignal`: the platform's `AbortSignal` type where one is declared, else
  `AbortSignalLike`.
- `AbortSignalLike`: root. The structural abort signal: `aborted`, `addEventListener`,
  `removeEventListener`.
