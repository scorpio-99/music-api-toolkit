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

## Errors

Every error the library throws on purpose extends `MusicApiError`; `instanceof MusicApiError`
separates them from programming errors. Each carries `provider`, the short module name
(`'wikimedia'`, `'musicbrainz'`, `'apple-music'`, `'ticketmaster'`, …), when it belongs to one.

| Class            | Extends         | Thrown when                                                                                             | Extra fields                              |
| ---------------- | --------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `MusicApiError`  | `Error`         | Base class; provider modules subclass it for answers that arrived but are no statement                  | `provider?`, `cause?`                     |
| `ConfigError`    | `MusicApiError` | A factory or helper is called with an invalid configuration (User-Agent, missing `fetch`, limits, TTLs) |                                           |
| `TimeoutError`   | `MusicApiError` | No complete answer, headers and body, within the budget                                                 | `timeoutMs`                               |
| `NetworkError`   | `MusicApiError` | `fetch` itself rejected, or the body read failed (DNS, reset, offline); `cause` is a redacted summary   |                                           |
| `HttpError`      | `MusicApiError` | A non-ok status the module does not treat as a definitive miss                                          | `status`, `url`, `code?`, `retryAfterMs?` |
| `RateLimitError` | `HttpError`     | HTTP 429, and what a provider module classifies as a throttle in its place                              | as `HttpError`                            |
| `ParseError`     | `MusicApiError` | An ok status whose body is not JSON                                                                     | `url`                                     |

Every constructor is `(message, options)`; the option types are exported (`MusicApiErrorOptions`,
`TimeoutErrorOptions`, `NetworkErrorOptions`, `HttpErrorOptions`, `ParseErrorOptions`).

`url` on `HttpError` and `ParseError` is always redacted to origin and path (`redactUrl`): a query
string can carry an API key, and it must not reach a log or a crash report.

`NetworkError` is safe to log whatever the fetch implementation threw. Some implementations put
the full request URL, query string included, into the message or into fields of their error. Its
`cause` is therefore never the original object but a new `Error` that carries the original's
`name`, its `message` (through `redactText`), a string or numeric `code`, and the same summary of
the original's own `cause`, at most four levels deep. To test what failed, read `cause.name` and
`cause.code`; `instanceof` on the cause does not see the original class.

The same split holds in every module:

- an invalid factory configuration throws `ConfigError` when the factory is called;
- an invalid argument of a call (an id that is not an id, a page past a cap, an unknown priority)
  is the built-in `TypeError` or `RangeError`, not a `MusicApiError`.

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

| Export                   | What it does                                                                                                                                                                                                                                                                                                                      |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FetchLike`              | The structural type of any fetch: `(url, init?) => Promise<response>`, with `FetchInitLike`, `FetchResponseLike` and `ResponseHeadersLike` for its parts. The platform `fetch`, a framework's replacement and a test fake all satisfy it. Every request is a GET, and the library reads a response through `text()`.              |
| `resolveFetch`           | The injected fetch, else the platform one; `ConfigError` when neither exists. Looked up when a factory runs, never at module load.                                                                                                                                                                                                |
| `requestJson`            | One GET, one attempt, no limiter: `requestJson(fetch, { provider, url, headers?, timeoutMs? })`. Never throws for an HTTP status; throws `TimeoutError`, `NetworkError` or `ParseError`. Sends no header of its own. On a non-ok status `data` is the parsed error body, or `undefined` when that is not JSON.                    |
| `toHttpError`            | The error for a non-ok response: `RateLimitError` on 429, else `HttpError`, with `retryAfterMs` from `Retry-After`.                                                                                                                                                                                                               |
| `withTimeout`            | `withTimeout(timeoutMs, run, options?)` runs a function with an abort signal and a deadline. At the deadline the signal aborts and the promise rejects with `TimeoutError`, whether or not the function honours the signal. It fits around any call that may never settle; a `run` that throws synchronously rejects.             |
| `DEFAULT_TIMEOUT_MS`     | `15000`.                                                                                                                                                                                                                                                                                                                          |
| `MAX_TIMER_MS`           | `2 ** 31 - 1`, the longest delay a platform timer takes. A timeout budget above it is cut to it.                                                                                                                                                                                                                                  |
| `sleep`                  | Resolves after the given milliseconds; a delay above `MAX_TIMER_MS` is waited out in parts.                                                                                                                                                                                                                                       |
| `retry`                  | Calls a function until it resolves, `delay` returns `null`, or `attempts` is used up; then rethrows the last error unchanged.                                                                                                                                                                                                     |
| `httpRetryDelay`         | The standard `delay` for `retry`: retries an `HttpError` with status 429, 500, 502, 503 or 504 after `backoffDelay`. Returns `null` (no retry) when the error's `retryAfterMs` is above `maxMs`, and for everything else, timeouts and network failures included.                                                                 |
| `backoffDelay`           | `min(retryAfterMs ?? baseMs * 2^attempt, maxMs) + random() * jitterMs`; `attempt` is the 0-based index of the attempt that just failed.                                                                                                                                                                                           |
| `retryAfterExceeds`      | `retryAfterExceeds(retryAfterMs, maxMs?)`: `true` when the server asked for a longer pause than `maxMs` (default `DEFAULT_BACKOFF_MAX_MS`).                                                                                                                                                                                       |
| `DEFAULT_BACKOFF_MAX_MS` | `10000`.                                                                                                                                                                                                                                                                                                                          |
| `parseRetryAfter`        | `Retry-After` in milliseconds, from delta-seconds or an HTTP date; `undefined` when missing, unparsable, zero or negative. The result is not bounded: cap it before sleeping on it.                                                                                                                                               |
| `redactUrl`              | Origin and path of a URL; query, fragment and credentials dropped.                                                                                                                                                                                                                                                                |
| `redactText`             | `redactText(text, url?)`: running text (a foreign error message) with every URL in it cut down as `redactUrl` does and a bare query string dropped. With the request's `url`, each literal occurrence of that URL's query string, fragment, userinfo and parameter values of four characters or more is replaced by `[redacted]`. |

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

At most `concurrency` tasks at once. `createSemaphore(1)` is the serial gate.

| Member                | Behaviour                                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `run(task, priority)` | Runs `task` once a slot is free and releases the slot when it settles. Waiters are served by ascending `priority` (default 0), first come first served within one. |
| `pause(ms)`           | Holds back every task that has not started yet for `ms` from now (the longer of this and a pause already in force).                                                |

Put it around the single request, not around a caller's loop: one logical lookup may fan out
several requests.

### `createRateLimiter(options)`

| Option         | Default | Meaning                                             |
| -------------- | ------- | --------------------------------------------------- |
| `maxPerWindow` | none    | At most this many dispatches inside any `windowMs`. |
| `windowMs`     | `1000`  | Length of the sliding window.                       |
| `minSpacingMs` | `0`     | Minimum gap between two dispatches, start to start. |

One of `maxPerWindow` and `minSpacingMs` is required (`ConfigError` otherwise).

| Member                       | Behaviour                                                                                                                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `acquire(priority)`          | Resolves when the caller may send one request. Ascending priority, first come first served within one. Rejects while blocked.                                                                                              |
| `pause(ms)`                  | No dispatch for `ms` from now (the longer of this and a pause already in force).                                                                                                                                           |
| `block(untilEpochMs, error)` | Until that time, every queued waiter and every new `acquire` rejects with `error`: the budget is known to be spent. A call that ends before a block already in force changes nothing: the longer block and its error stay. |
| `blockedUntil()`             | The epoch milliseconds a block lasts until, or 0.                                                                                                                                                                          |

Spacing is start to start: the limiter does not wait for a request to finish, so a stalled request
does not hold the turn behind it. Combine it with `createSemaphore(1)` where strictly serial
execution is wanted. Call `acquire` for real network requests only; a cache hit must never wait
there.

### `mapWithConcurrency(items, limit, task)`

Runs `task` over `items` with at most `limit` running at once and returns the results in input
order. The first rejection rejects the whole call. It bounds promise pressure, not request rate:
the rate belongs to a limiter at the request. After a rejection the other workers finish the item
they hold and take no further one.

## The Cache contract

Every caching module takes the same option:

| `cache` option | Result                                                                                         |
| -------------- | ---------------------------------------------------------------------------------------------- |
| omitted        | The client creates its own `createMemoryCache()`.                                              |
| `false`        | Nothing is stored. Concurrent identical calls still share one request.                         |
| a `Cache`      | Your implementation. Several clients may share one: every key starts with its module's prefix. |

`resolveCache(cache)` is the function that implements this rule.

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

`peek` returns the stored copy whatever its age (the caller compares `ageMs` with its own TTL), or
`null`. `clear(prefixes)` drops the entries whose key starts with one of the prefixes; `clear()`
drops everything and detaches the requests in flight, which still answer their callers but store
nothing.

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

### What the modules do with it

One `refresh` rule holds in every module that caches: `refresh: true` goes to the network, and
when that request fails the failure surfaces. No stored copy answers a failed refresh, in any
module.

Without `refresh`, a stored answer within its lifetime is returned without a request. What happens
when the request then fails differs by module:

| Module                           | A failed read without `refresh`                                                                                                                                                                                   |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| apple-music, wikidata, wikipedia | Rejects. A stored copy past its lifetime never answers (`neverStale`).                                                                                                                                            |
| identity                         | `resolveArtistLinks` and `resolveEntityLinks` may answer from the last complete result stored for the artist, even one past its lifetime, and flag it `stale: true` with the `error`. Never from a stored "none". |
| ticketmaster                     | May answer from a stored copy no older than `staleIfErrorMs` (default and ceiling 24 hours), never after a 401 or 403 and never from a stored miss or an empty result.                                            |

The details are on each module's page.

### Keys

Keys are opaque strings. Each carries everything its answer depends on (storefront, language,
option values) behind a module prefix and an internal version segment:

| Module       | Prefix          |
| ------------ | --------------- |
| apple-music  | `apple-music:`  |
| wikidata     | `wikidata:`     |
| wikipedia    | `wikipedia:`    |
| identity     | `identity:`     |
| ticketmaster | `ticketmaster:` |

The prefixes are stable and are what `clear(['ticketmaster:'])` is for. Everything after the prefix
is not public API and may change between releases; do not parse it. No key contains an API key or a
token.

### The in-memory default

`createMemoryCache(options)` holds entries for one process, with no persistence.

| Option       | Default | Meaning                                                                                                                                                                       |
| ------------ | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxEntries` | `500`   | Entry cap; the least recently used entry goes first. With `0` nothing is stored (de-duplication only).                                                                        |
| `maxStaleMs` | 30 days | The oldest kept copy that may still answer a failed fetch, measured from the moment it was stored (the age `staleIfError` and `peek` report). `0` switches stale answers off. |

Both options are validated (`ConfigError`). What a key gets past its expiry is `maxStaleMs` minus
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

// A user signs out, or a provider asks for removal: drop one module's entries.
cache.clear(['ticketmaster:']);
```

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
- A persistent cache keeps provider data on a device. Keep the retention within each provider's
  terms: entries are not deleted when their TTL ends, so remove what you no longer need with
  `clear(prefixes)`. For Ticketmaster event data and Apple Music content that means the default
  lifetimes, not an archive.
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

`Logger` has two methods, `debug` and `warn`; `console` satisfies it. The default in every module
is `silentLogger`, which says nothing. The library logs what it does not throw: a throttle it
backed off from, a fallback it took, an optional read that failed. Log lines carry redacted URLs
only.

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

`createUserAgent` builds `name/version (contact)`; `assertUserAgent` returns the trimmed string or
throws `ConfigError` naming what is wrong. Rejected are: an empty string, a missing version or
contact, a contact that is neither an `http(s)` URL nor an e-mail address, non-ASCII or control
characters, a browser string (`Mozilla/…` or any `AppleWebKit/`, `Gecko/`, `Chrome/`, `Safari/`,
`Firefox/` token), and a bare HTTP-library default as the product (`okhttp`, `node`, `node-fetch`,
`undici`, `axios`, `curl`, `python-requests`, `Dalvik`, `CFNetwork`, `Darwin`).

The rule behind it: Wikimedia and MusicBrainz require a client that identifies itself and sort
generic and browser-like strings into their strictest rate class or refuse them.

## Text helpers

- `foldName(value)`: the name-matching fold. NFD, combining marks removed, lower case, outer
  whitespace trimmed, so "Beyoncé" and "beyonce " compare equal. Not locale-aware on purpose.
- `decodeHtmlEntities(text)`: numeric references and `&nbsp; &amp; &lt; &gt; &quot; &apos;`.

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
