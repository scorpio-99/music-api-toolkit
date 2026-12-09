# wikimedia

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
```

The one request gate for every Wikimedia host: `www.wikidata.org`, every `*.wikipedia.org` and
`wikimedia.org` (the pageviews API). It checks the format of the User-Agent you give it and sends
it, paces the requests of one client instance (the defaults follow the published limits for
unauthenticated clients, and every one of them is an option), and pauses when a host throttles.

The `wikidata` and `wikipedia` modules send all their requests through a client created here, and
the [identity bridge](identity.md) reads through those two. **Create one per process and pass the
same instance to every module.** The limits are counted per instance; two instances send two full
shares.

The error classes named on this page (`ConfigError`, `RateLimitError`, `HttpError`,
`TimeoutError`, `NetworkError`, `ParseError`) and the types `FetchLike`, `Logger` and
`UserAgentParts` are exported by `music-api-toolkit/core` (and by the root entry), see
[core](core.md). `WikimediaApiError` is exported by this module.

## Usage

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikipediaClient } from 'music-api-toolkit/wikipedia';

const wikimedia = createWikimediaClient({
  userAgent: { name: 'my-app', version: '1.0.0', contact: 'https://example.org/contact' },
});

const wikidata = createWikidataClient({ wikimedia });
const wikipedia = createWikipediaClient({ wikimedia });
```

You can also call the hosts directly. Both methods go through the same gate:

```ts
// An Action API read; `format=json` and `origin=*` are added.
const info = await wikimedia.action<{ query?: { pages?: unknown[] } }>('en.wikipedia.org', {
  action: 'query',
  prop: 'info',
  titles: 'Example',
  formatversion: '2',
});

// Any https URL on wikidata.org, wikipedia.org or wikimedia.org. HTTP 404 resolves `null`.
const summary = await wikimedia.getJson<{ extract?: string }>(
  'https://en.wikipedia.org/api/rest_v1/page/summary/Example',
  { priority: 'high', timeoutMs: 8_000 },
);
```

The limits and pauses are configuration:

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const tuned = createWikimediaClient({
  userAgent: 'my-app/1.0.0 (https://example.org/contact)',
  timeoutMs: 10_000,
  limits: { requestsPerSecond: 4, requestsPerMinute: 180, minIntervalMs: 250 },
  retry: { baseDelayMs: 5_000, maxDelayMs: 60_000 },
  maxCooldownWaitMs: 10_000,
  maxCooldownMs: 300_000,
  slowRequest: { thresholdMs: 1_000, pauseMs: 5_000 },
});
```

## Configuration

`createWikimediaClient(config)` takes a `WikimediaClientConfig`:

| Option                      | Default          | Meaning                                                                                                                                                                                                                                                                                        |
| --------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `userAgent`                 | required         | `name/version (contact)` as a string, or `{ name, version, contact }` (`UserAgentParts`). The contact is a URL or an e-mail address. `ConfigError` without a compliant one, and for a browser-like or HTTP-library string. Sent as `User-Agent` and as `Api-User-Agent`.                       |
| `fetch`                     | platform `fetch` | Any `FetchLike`. Looked up when the factory runs; `ConfigError` when the runtime has none.                                                                                                                                                                                                     |
| `logger`                    | silent           | A `Logger` (`{ debug, warn }`). A logger that throws or rejects never fails a request.                                                                                                                                                                                                         |
| `timeoutMs`                 | `15000`          | Budget of one request, headers and body. A positive number.                                                                                                                                                                                                                                    |
| `limits.actionConcurrency`  | `1`              | Requests at once on the Action API (`/w/api.php`), counted across every host, wikidata.org included.                                                                                                                                                                                           |
| `limits.restConcurrency`    | `3`              | Requests at once on the REST lane: every URL that is neither the Action API nor a metrics endpoint.                                                                                                                                                                                            |
| `limits.metricsConcurrency` | `1`              | Requests at once on the metrics endpoints (`wikimedia.org/api/rest_v1/metrics/…`, pageviews included). This lane runs beside the REST lane.                                                                                                                                                    |
| `limits.minIntervalMs`      | `250`            | Minimum start-to-start spacing inside one lane. `0` switches the spacing off. It smooths a lane's burst; it does not bound the client, because the lanes run side by side.                                                                                                                     |
| `limits.requestsPerSecond`  | `4`              | Requests started in any span of one second, counted across all lanes. A positive integer, or `false` for no per-second budget. The provider asks unauthenticated clients to stay below 5 a second.                                                                                             |
| `limits.requestsPerMinute`  | `180`            | Requests started in any span of one minute, counted across all lanes. A positive integer, or `false` for no per-minute budget. The provider asks for at most 200 a minute; the default stays a tenth below it (see the budgets under [Behaviour](#behaviour-and-the-provider-rule-behind-it)). |
| `limits.maxConcurrent`      | `false`          | Requests at once across all three lanes. `false`: none beyond the lane ceilings, which add up to 5 with the defaults. A positive integer puts one ceiling over the lanes; each lane keeps its own.                                                                                             |
| `retry.baseDelayMs`         | `5000`           | The pause after a throttle answer that names no `Retry-After`; doubled per consecutive throttle. A non-negative number.                                                                                                                                                                        |
| `retry.maxDelayMs`          | `60000`          | Ceiling of that pause. It returns to `baseDelayMs` after the first answered request. A non-negative number.                                                                                                                                                                                    |
| `maxCooldownWaitMs`         | `10000`          | A request that would wait longer than this for a pause to end is not queued and not sent: it rejects with `RateLimitError` at once, `retryAfterMs` being what is left of the pause. A non-negative number; `0` never waits.                                                                    |
| `maxCooldownMs`             | `300000`         | The longest pause one throttle answer can start, whatever its `Retry-After` says. A positive number.                                                                                                                                                                                           |
| `slowRequest.thresholdMs`   | `1000`           | Action API only: a request that took longer than this, answered or not, holds the next one back.                                                                                                                                                                                               |
| `slowRequest.pauseMs`       | `5000`           | For this long. `slowRequest: false` switches the rule off.                                                                                                                                                                                                                                     |

`retry` (`WikimediaRetryConfig`) has no `attempts` field: this client sends each request once and
never re-sends it. The pause holds back the requests that come next.

The factory throws `ConfigError` (with `provider: 'wikimedia'`) for a configuration that is not an
object, for an option name it does not know (at the top level and inside `limits`, `retry` and
`slowRequest`), for a `limits`, `retry` or `slowRequest` that is not an object (`null` included;
`slowRequest` may be `false`), and for an invalid value: the concurrencies are positive
integers, the two budgets and `maxConcurrent` positive integers or `false`, the durations non-negative finite numbers, `timeoutMs` and `maxCooldownMs`
positive finite numbers.

The spacings and windows are kept by the [core](core.md) rate limiter, which adds a few
milliseconds to each (its margin against coarse clocks and early timers).

Per-request options (`WikimediaReadOptions`):

| Option      | Default      | Meaning                                                                                                                                                                                 |
| ----------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `priority`  | `'normal'`   | A `WikimediaRequestPriority`: `'high'` for a read a person is waiting on, `'normal'` for bulk and fan-out reads, `'low'` for background work. Any other value rejects with `TypeError`. |
| `timeoutMs` | the client's | Overrides the client's `timeoutMs` for this request. A value that is not a positive finite number rejects with `RangeError`.                                                            |

A freed lane slot and every turn of the shared budgets go to the oldest waiter of the highest
priority, first come first served within one. A running request is never pre-empted, and a `'low'`
request can wait for as long as higher ones keep arriving.

## Methods

| Method                              | Resolves                    | Notes                                                                                                                                                                                                                       |
| ----------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getJson<T>(url, options?)`         | `T`, or `null` for HTTP 404 | The lane follows from the URL: `/w/api.php` is the Action lane (also with a doubled leading slash or a trailing path), a metrics path on wikimedia.org the metrics lane, everything else the REST lane.                     |
| `action<T>(host, params, options?)` | `T`                         | An Action API read on `host` (a host name without scheme or path); `format=json` and `origin=*` are added and cannot be overridden. HTTP 404 rejects here: the endpoint itself is missing, which says nothing about a page. |

Both make one attempt; nothing is retried in this module. Neither sends a conditional header.

## Behaviour and the provider rule behind it

The provider rules quoted here are the ones linked under [Terms](#terms). Every limit is a default
you can override, and every count is kept by one client instance on the device's clock.

- **User-Agent.** The Wikimedia User-Agent policy requires a client name, a version and a contact;
  requests without one, or with a generic one, are answered with HTTP 403, and a browser's
  User-Agent must never be copied. The factory checks the format: it refuses to create a client
  without a string of that shape, and refuses browser-like and HTTP-library strings (see
  [core](core.md#user-agent-helper)). Whether the name and the contact are really yours is not
  something the library can check.
- **`Api-User-Agent`.** The string is sent as `User-Agent` and as `Api-User-Agent`. A browser
  silently drops the first from a request made by a page; the second is the header Wikimedia reads
  in its place.
- **Three lanes.** The lane follows from the URL. The Action lane (`/w/api.php` on any host) runs 1
  request at a time by default: the published concurrency for unauthenticated clients on the
  Action API, which this library reads as one lane for all hosts, not one per host. The REST lane
  runs 3 at a time by default, the published concurrency for the REST API. The metrics lane
  (`wikimedia.org/api/rest_v1/metrics/…`) runs 1 at a time by default; that is this library's own
  choice. The lanes run side by side and nothing caps their sum: with the defaults up to 3 REST
  requests, 1 metrics request and 1 Action request are under way at once, so up to 4 requests on
  `rest_v1`-style endpoints. Set `limits.restConcurrency: 2` if you want REST and metrics together
  to stay at 3.
- **One ceiling across the lanes.** `limits.maxConcurrent` (default `false`: none) caps the
  requests under way at once whatever their lane, for a caller with a budget of its own (a metered
  connection, a device that should hold few sockets open). The lane ceilings still hold below it,
  and a freed place goes by priority to a request that already has its lane's turn. With
  `maxConcurrent: 2` a pageview read no longer has to be bought by lowering `restConcurrency`.
- **A cold start is slow by design.** Many Action reads in a row run one after the other; the
  caches of the modules above hide that after the first run.
- **Second and minute budgets.** The published limits are below 5 requests a second, and 200
  requests a minute for unauthenticated requests with a compliant User-Agent. This library counts
  both across all three lanes: `requestsPerSecond` (default 4) and `requestsPerMinute`
  (default 180). The minute default is a tenth below the published 200 on purpose: the server
  counts on its own clock and by arrival, so a full minute sent here can arrive as more than 200
  in a minute there, and everything else behind the same address counts against the same figure.
  Either budget takes `false` to switch it off, for a client whose pace is set elsewhere (an
  authenticated or agreed rate, a proxy that paces); this library does not check what you send
  then against the published limits. The per-lane spacing `minIntervalMs` alone would not bound the client: three lanes
  at 250 ms each could start twelve requests a second. The counts are taken when a request's turn
  is handed out; what the server counts also depends on the network in between.
- **429 and 503.** Both reject with `RateLimitError` and pause every lane. A `Retry-After` is
  honoured; without one the pause is `retry.baseDelayMs` (5 seconds by default, the provider's
  "wait at least 5 seconds"; the option has no floor) and doubles per consecutive throttle up to
  `retry.maxDelayMs`, starting at the base again after the first answered request. Throttle
  answers to requests that were already under way when the pause began count as the same burst and
  do not double it again. An Action API body with the code `ratelimited` or `maxlag` is treated
  the same way. The rejected request is not sent again.
- **A bounded pause.** No single throttle answer pauses the client for longer than `maxCooldownMs`
  (5 minutes by default), whatever its `Retry-After` says: a mistaken header naming a date years
  ahead would otherwise close the client for the life of the process. After the bounded pause the
  next request is sent, and a server that still declines starts the next pause. The error of the
  rejected request carries the server's own, unbounded `retryAfterMs`.
- **Fail fast on a long pause.** A request is not parked for longer than `maxCooldownWaitMs`; it
  rejects with `RateLimitError`, unsent, so a screen can show its failure state instead of hanging.
  That holds for requests already queued when the pause starts. A shorter pause is waited out.
- **Slow requests.** The provider's rules ask a client to wait 5 seconds after a request that took
  more than 1 second to serve. This library applies that on the Action lane only: a request there
  that took longer than `slowRequest.thresholdMs` holds the lane's next one back for
  `slowRequest.pauseMs`; one that timed out or lost its connection after the threshold counts too.
  REST and metrics requests start no such pause. The client can only measure the time to the
  complete answer, so a slow connection triggers the rule as well; switch it off with
  `slowRequest: false` if that hurts.
- **Errors under HTTP 200.** The Action API reports a failed or refused read as an `error` body
  with status 200. The client turns every such body into a rejection, on `action` and on `getJson`
  for `/w/api.php` URLs. It is never read as "has none".
- **403 starts no pause.** It means the client is refused (usually the User-Agent), which waiting
  does not fix. The error message says so.
- **Timeouts name the host.** A `TimeoutError` from this client names the host that did not answer.

The limits are counted per client instance. A second instance, another process, or other devices
behind one IP address share the provider's budget, and the library cannot see that.

The defaults are at or below the published limits for unauthenticated requests; the library does
not check a raised value against them. Wikimedia points high-volume and commercial users to
Wikimedia Enterprise.

## Errors

| Error                                        | When                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`                                | From the factory: a configuration that is not an object, an unknown option, a missing or non-compliant User-Agent, no `fetch` in the runtime, or an invalid limit, timeout, retry or pause value. Those raised for this module's own options carry `provider: 'wikimedia'`.                                                                                                                        |
| `TypeError`                                  | A URL that is not https on wikidata.org, wikipedia.org, wikimedia.org or a subdomain; a `host` that is not one of them; an unknown `priority`. Before any request.                                                                                                                                                                                                                                 |
| `RangeError`                                 | A per-request `timeoutMs` that is not a positive finite number. Before any request.                                                                                                                                                                                                                                                                                                                |
| `RateLimitError`                             | HTTP 429, HTTP 503, an Action body `ratelimited` / `maxlag` (its `status` stays 200), or a request not sent because a pause lasts longer than `maxCooldownWaitMs` (its `status` is 429 although no response exists). `retryAfterMs` is the server's own figure when the answer named a usable `Retry-After` and `undefined` when it did not; on an unsent request it is what is left of the pause. |
| `HttpError`                                  | 403, 408, every other 5xx and every other 4xx; 404 on `action`.                                                                                                                                                                                                                                                                                                                                    |
| `WikimediaApiError`                          | Any other Action API `error` body. Carries the `host` and the API's `code` (`no-such-entity`, …), or `'unknown'` when the body names none. Extends `MusicApiError`.                                                                                                                                                                                                                                |
| `TimeoutError`, `NetworkError`, `ParseError` | No complete answer in time, a failed connection, an ok answer that is not JSON.                                                                                                                                                                                                                                                                                                                    |

Every message this module raises starts with `wikimedia:`.

`getJson` resolves `null` only for HTTP 404, the definitive "no such page / no data".

## Unverified against the live API

This module's tests run against a stub `fetch`; none of them sends a request to a Wikimedia host.
The limits above are the published ones, read on 2026-12-09; Wikimedia describes the API rate
limits as new in 2026 and subject to experimentation and change. Check the linked pages before you
rely on a number. Whether the provider counts requests to the metrics endpoints toward its REST
concurrency is not stated in those pages as read.

## Terms

The provider's rules are in the
[Wikimedia Foundation User-Agent Policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy),
[Wikimedia APIs: rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits) and the
[robot policy](https://wikitech.wikimedia.org/wiki/Robot_policy). As read on 2026-12-09 they say:

- A User-Agent with the client's name, version and a contact (URL or e-mail address) is required;
  requests without one, or with a generic one, fail with HTTP 403. Never copy a browser's
  User-Agent. JavaScript in a browser cannot set the header and uses `Api-User-Agent`.
- 200 requests a minute for unauthenticated requests with a compliant User-Agent, 10 without.
- For unauthenticated clients: Action API concurrency 1, REST API concurrency 3, below 5 requests
  a second.
- Honour `Retry-After` on a 429; otherwise wait at least 5 seconds or back off exponentially.
- After a request that takes more than 1 second to serve, wait 5 seconds before the next.
- High-volume and commercial users are referred to Wikimedia Enterprise.

You are bound by these documents as they stand when you use the service; read them yourself.
This library is not affiliated with, endorsed or sponsored by the Wikimedia Foundation. Wikipedia
and Wikidata are trademarks of their owner.

## Exports

Everything `music-api-toolkit/wikimedia` exports (the root entry re-exports the same names).

### Factory

- `createWikimediaClient`: `(config: WikimediaClientConfig) => WikimediaClient`; the one client for every Wikimedia host.

### Client type

- `WikimediaClient`: the object the factory returns: `getJson` and `action`.

### Config and option types

- `WikimediaClientConfig`: the factory's options (`userAgent`, `fetch`, `logger`, `timeoutMs`, `limits`, `retry`, `maxCooldownWaitMs`, `maxCooldownMs`, `slowRequest`).
- `WikimediaLimits`: the `limits` object: three lane concurrencies, `minIntervalMs`, `requestsPerSecond`, `requestsPerMinute` (each a number or `false`), `maxConcurrent`.
- `WikimediaRetryConfig`: the `retry` object: `baseDelayMs`, `maxDelayMs`.
- `WikimediaReadOptions`: per-request options: `priority`, `timeoutMs`.
- `WikimediaRequestPriority`: `'high' | 'normal' | 'low'`.

### Errors

- `WikimediaApiError`: an Action API `error` body; carries `code` and `host`.
- `WikimediaApiErrorOptions`: the constructor options of `WikimediaApiError` (`code`, `host`, plus those of `MusicApiError`).
