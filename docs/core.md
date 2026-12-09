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

| Class            | Extends         | Thrown when                                                                                       | Extra fields                              |
| ---------------- | --------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `MusicApiError`  | `Error`         | Base class; provider modules subclass it for answers that arrived but are no statement            | `provider?`, `cause?`                     |
| `ConfigError`    | `MusicApiError` | A factory or helper is called with an invalid configuration (User-Agent, missing `fetch`, limits) |                                           |
| `TimeoutError`   | `MusicApiError` | No complete answer, headers and body, within the budget                                           | `timeoutMs`                               |
| `NetworkError`   | `MusicApiError` | `fetch` itself rejected, or the body read failed (DNS, reset, offline); the original is `cause`   |                                           |
| `HttpError`      | `MusicApiError` | A non-ok status the module does not treat as a definitive miss                                    | `status`, `url`, `code?`, `retryAfterMs?` |
| `RateLimitError` | `HttpError`     | HTTP 429 (and what a provider uses in its place)                                                  | as `HttpError`                            |
| `ParseError`     | `MusicApiError` | An ok status whose body is not JSON                                                               | `url`                                     |

`url` on `HttpError` and `ParseError` is always redacted to origin and path (`redactUrl`): a query
string can carry an API key, and it must not reach a log or a crash report.

Argument mistakes (an id that is not an id, a page past a cap) are reported as the built-in
`TypeError` and `RangeError`, not as `MusicApiError`.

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

| Export               | What it does                                                                                                                                                                        |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FetchLike`          | The structural type of any fetch: `(url, init?) => Promise<response>`. The platform `fetch`, a framework's replacement and a test fake all satisfy it. Every request is a GET.      |
| `resolveFetch`       | The injected fetch, else the platform one; `ConfigError` when neither exists. Looked up when a factory runs, never at module load.                                                  |
| `requestJson`        | One GET, one attempt, no limiter. Never throws for an HTTP status; throws `TimeoutError`, `NetworkError` or `ParseError`. Sends no header of its own.                               |
| `toHttpError`        | The error for a non-ok response: `RateLimitError` on 429, else `HttpError`, with `retryAfterMs` from `Retry-After`.                                                                 |
| `withTimeout`        | Runs a function with an abort signal and a deadline. At the deadline the signal aborts and the promise rejects with `TimeoutError`, whether or not the function honours the signal. |
| `DEFAULT_TIMEOUT_MS` | `15000`.                                                                                                                                                                            |
| `sleep`              | Resolves after the given milliseconds.                                                                                                                                              |
| `retry`              | Calls a function until it resolves, `delay` returns `null`, or `attempts` is used up; then rethrows the last error unchanged.                                                       |
| `httpRetryDelay`     | The standard `delay` for `retry`: retries an `HttpError` with status 429, 500, 502, 503 or 504 after `backoffDelay`. Timeouts and network failures are not retried.                 |
| `backoffDelay`       | `min(retryAfterMs ?? baseMs * 2^attempt, maxMs) + random * jitterMs`.                                                                                                               |
| `parseRetryAfter`    | `Retry-After` in milliseconds, from delta-seconds or an HTTP date; `undefined` when missing or unusable.                                                                            |
| `redactUrl`          | Origin and path of a URL; query, fragment and credentials dropped.                                                                                                                  |

`BackoffOptions` defaults: `baseMs` 500, `maxMs` 10 000 (also the ceiling for a server-named
`Retry-After`), `jitterMs` 500.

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

| Member                       | Behaviour                                                                                                                     |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `acquire(priority)`          | Resolves when the caller may send one request. Ascending priority, first come first served within one. Rejects while blocked. |
| `pause(ms)`                  | No dispatch for `ms` from now.                                                                                                |
| `block(untilEpochMs, error)` | Until that time, every queued waiter and every new `acquire` rejects with `error`: the budget is known to be spent.           |
| `blockedUntil()`             | The epoch milliseconds a block lasts until, or 0.                                                                             |

Spacing is start to start: the limiter does not wait for a request to finish, so a stalled request
does not hold the turn behind it. Combine it with `createSemaphore(1)` where strictly serial
execution is wanted. Call `acquire` for real network requests only; a cache hit must never wait
there.

### `mapWithConcurrency(items, limit, task)`

Runs `task` over `items` with at most `limit` running at once and returns the results in input
order. The first rejection rejects the whole call. It bounds promise pressure, not request rate:
the rate belongs to a limiter at the request.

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
4. When the fetcher throws and a kept copy exists, `wrap` resolves with that copy instead of
   rejecting, even one older than its TTL. A kept `null` never answers a failure. With no usable
   copy it rejects with the fetcher's error, unchanged.
5. `refresh: true` skips a fresh entry and runs the fetcher. Stored copies are not cleared first,
   so a failed refresh is still answered by one. A request already in flight for the key is
   joined.

`peek` returns the stored copy whatever its age (the caller compares `ageMs` with its own TTL), or
`null`. `clear(prefixes)` drops the entries whose key starts with one of the prefixes; `clear()`
drops everything and detaches the requests in flight, which still answer their callers but store
nothing.

### Wrap options

| Option          | Default     | Meaning                                                                                                                                                          |
| --------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refresh`       | `false`     | The caller wants the network (rule 5).                                                                                                                           |
| `persist`       | `true`      | `false` keeps the key out of durable storage and gives it no stale fallback: for high-cardinality keys such as typed search terms.                               |
| `shouldPersist` | always      | Return `false` for a valid answer that is not worth keeping (an empty assembled list): it is held for its TTL but does not replace the kept copy.                |
| `ttlFor`        | `ttlMs`     | The TTL for this value: a miss usually deserves a shorter life than a hit.                                                                                       |
| `staleIfError`  | every error | Decides whether a kept copy of age `ageMs` may answer this error. Return `false` for an error no old copy should hide (a rejected credential) or a copy too old. |
| `quotaBound`    | `false`     | The fetch spends a scarce shared budget. An implementation that revalidates in the background must pace that for this key.                                       |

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

| Option       | Default | Meaning                                                                                                |
| ------------ | ------- | ------------------------------------------------------------------------------------------------------ |
| `maxEntries` | `500`   | Entry cap; the least recently used entry goes first. With `0` nothing is stored (de-duplication only). |
| `maxStaleMs` | 7 days  | The oldest kept copy that may still answer a failed fetch. Keep it at or above the longest TTL in use. |

A copy that answered a failure is served for up to five minutes without asking again, so re-reads
during an outage do not re-run every fetcher.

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
  /** The oldest stored copy that may still answer a failed fetch. */
  maxStaleMs?: number;
}

export function createPersistentCache(store: KeyValueStore, options?: PersistentCacheOptions): Cache {
  const namespace = options?.namespace ?? 'music-api-toolkit/';
  const maxStaleMs = options?.maxStaleMs ?? 7 * 24 * 60 * 60 * 1000;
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
      if (newest !== null && newest.expiresAt > Date.now() && wrapOptions?.refresh !== true) {
        return newest.value as T;
      }

      let value: T;
      try {
        value = await fetcher();
      } catch (error) {
        const ageMs = stored === null ? 0 : Date.now() - stored.storedAt;
        const usable =
          !flight.detached &&
          stored !== null &&
          stored.value !== null &&
          ageMs <= maxStaleMs &&
          wrapOptions?.staleIfError?.(error, ageMs) !== false;
        if (usable) return stored.value as T;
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

Notes for your own adapter:

- Values are JSON-serialisable, and callers treat them as read-only; you may hand every caller the
  same object.
- A persistent cache keeps provider data on a device. Keep the retention within each provider's
  terms: for Ticketmaster event data and Apple Music content that means the default lifetimes, not
  an archive.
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

- `createMemoryCache`: when a `refresh` fails and the key has no kept copy, the fresh copy that the
  refresh skipped answers the failure, and that copy may be a stored `null`. Rule 4 ("a kept `null`
  never answers a failure") is therefore not met on this one path. The Ticketmaster module guards
  against it itself.
- `Cache` has no way to return a value without storing it. A module that needs this throws an
  internal signal out of the fetcher and catches it around `wrap`.
- `backoffDelay` uses `Math.random`; the random source cannot be injected.
- There is no public cancellation (`signal`) option in this release.

## Unverified against the live API

Nothing in this module depends on the behaviour of a provider.

## Terms

The module calls no provider by itself. The limits and duties of each provider are on the page of
its module.
