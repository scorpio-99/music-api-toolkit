# wikimedia

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
```

The one request gate for every Wikimedia host: `www.wikidata.org`, every `*.wikipedia.org` and
`wikimedia.org` (the pageviews API). It sends the required User-Agent, keeps the requests inside
the published limits for clients without an agreement, and backs off when a host throttles.

The `wikidata` and `wikipedia` modules send all their requests through a client created here.
**Create one per process and pass the same instance to both.** The limits are counted per
instance; two instances send two full shares.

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
const tuned = createWikimediaClient({
  userAgent: 'my-app/1.0.0 (https://example.org/contact)',
  timeoutMs: 10_000,
  limits: { requestsPerSecond: 4, requestsPerMinute: 180, minIntervalMs: 250 },
  backoff: { baseMs: 5_000, maxMs: 60_000 },
  maxCooldownWaitMs: 10_000,
  maxCooldownMs: 300_000,
  slowRequest: { thresholdMs: 1_000, pauseMs: 5_000 },
});
```

## Configuration

`createWikimediaClient(config)`:

| Option                      | Default          | Meaning                                                                                                                                                                                                |
| --------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `userAgent`                 | required         | `name/version (contact)` as a string, or `{ name, version, contact }`. The contact is a URL or an e-mail address. `ConfigError` without a compliant one. Sent as `User-Agent` and as `Api-User-Agent`. |
| `fetch`                     | platform `fetch` | Any `FetchLike`.                                                                                                                                                                                       |
| `logger`                    | silent           | `{ debug, warn }`.                                                                                                                                                                                     |
| `timeoutMs`                 | `15000`          | Budget of one request, headers and body.                                                                                                                                                               |
| `limits.actionConcurrency`  | `1`              | Requests at once on the Action API (`/w/api.php`), counted across every host, wikidata.org included.                                                                                                   |
| `limits.restConcurrency`    | `3`              | Requests at once on everything else (REST endpoints).                                                                                                                                                  |
| `limits.metricsConcurrency` | `1`              | Requests at once on the metrics endpoints (`wikimedia.org/api/rest_v1/metrics/…`, pageviews included).                                                                                                 |
| `limits.minIntervalMs`      | `250`            | Minimum start-to-start spacing inside one lane. `0` switches the spacing off. It smooths a lane's burst; it does not bound the client, because the lanes run side by side.                             |
| `limits.requestsPerSecond`  | `4`              | Requests started in any one second, counted across all lanes. A positive integer; it cannot be switched off.                                                                                           |
| `limits.requestsPerMinute`  | `180`            | Requests started in any one minute, counted across all lanes.                                                                                                                                          |
| `backoff.baseMs`            | `5000`           | Pause after a 429/503 that names no `Retry-After`; doubled per consecutive throttle.                                                                                                                   |
| `backoff.maxMs`             | `60000`          | Ceiling of that pause. It returns to `baseMs` after the first answered request.                                                                                                                        |
| `maxCooldownWaitMs`         | `10000`          | A request that would wait longer than this for a pause to end is not queued and not sent: it rejects with `RateLimitError` at once, `retryAfterMs` being what is left of the pause.                    |
| `maxCooldownMs`             | `300000`         | The longest pause one throttle answer can start, whatever its `Retry-After` says.                                                                                                                      |
| `slowRequest.thresholdMs`   | `1000`           | Action API only: a request that took longer than this, answered or not, holds the next one back.                                                                                                       |
| `slowRequest.pauseMs`       | `5000`           | For this long. `slowRequest: false` switches the rule off.                                                                                                                                             |

An invalid `limits`, `backoff`, `timeoutMs`, `slowRequest` or cooldown value throws `ConfigError`
when the client is created: the concurrencies and the two budgets are positive integers, the
durations non-negative finite numbers, `timeoutMs` a positive finite number.

Per-request options (`WikimediaRequestOptions`):

| Option      | Default      | Meaning                                                                                                                                                   |
| ----------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `priority`  | `'normal'`   | `'high'` for a read a person is waiting on, `'normal'` for bulk and fan-out reads, `'low'` for background work. Any other value rejects with `TypeError`. |
| `timeoutMs` | the client's | Overrides the client's `timeoutMs` for this request. A value that is not a positive finite number rejects with `RangeError`.                              |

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

- **User-Agent.** The Wikimedia User-Agent policy requires a client name, a version and a contact;
  requests without one, or with a generic one, are answered with HTTP 403, and a browser's
  User-Agent must never be copied. The factory therefore refuses to create a client without a
  compliant string, and refuses browser-like and HTTP-library strings (see
  [core](core.md#user-agent-helper)).
- **`Api-User-Agent`.** The string is sent as `User-Agent` and as `Api-User-Agent`. A browser
  silently drops the first from a request made by a page; the second is the header Wikimedia reads
  in its place.
- **Action API one at a time.** The published limit for unauthenticated clients is a concurrency
  of 1 on the Action API. The library reads it strictly: one lane for all hosts, not one per host.
  A cold start that needs many Action reads is therefore slow by design; the caches of the modules
  above hide that after the first run.
- **REST three at a time.** The published limit for unauthenticated clients.
- **Metrics one at a time.** Per the Analytics API documentation a client waits for each answer
  before it sends the next request.
- **Second and minute budgets.** The policy asks for fewer than 5 requests a second for the client
  as a whole and allows 200 a minute with a compliant User-Agent. Both are counted across all three
  lanes: `requestsPerSecond` (default 4) and `requestsPerMinute` (default 180) stay under them. The
  per-lane spacing `minIntervalMs` alone would not: three lanes at 250 ms each could start twelve
  requests a second.
- **429 and 503.** Both reject with `RateLimitError` and pause every lane. `Retry-After` is
  honoured; without one the client waits at least 5 seconds (`backoff.baseMs`) and doubles the wait
  per consecutive throttle up to `backoff.maxMs`, starting at the base again after the first
  answered request. Throttle answers to requests that were already under way when the pause began
  count as the same burst and do not double it again. An Action API body with the code
  `ratelimited` or `maxlag` is treated the same way.
- **A bounded pause.** No single throttle answer pauses the client for longer than `maxCooldownMs`
  (5 minutes by default), whatever its `Retry-After` says: a mistaken header naming a date years
  ahead would otherwise close the client for the life of the process. After the bounded pause the
  next request is sent, and a server that still declines starts the next pause. The error of the
  rejected request carries the server's own, unbounded `retryAfterMs`.
- **Fail fast on a long pause.** A request is not parked for longer than `maxCooldownWaitMs`; it
  rejects with `RateLimitError`, unsent, so a screen can show its failure state instead of hanging.
  That holds for requests already queued when the pause starts. A shorter pause is waited out.
- **Slow requests.** The robot policy asks a client to wait 5 seconds after a request that took
  more than 1 second to serve. On the Action lane, a request that took longer than
  `slowRequest.thresholdMs` holds the next one back for `slowRequest.pauseMs`; one that timed out
  or lost its connection after the threshold counts too. The client can only measure the time to
  the complete answer, so a slow connection triggers the rule as well; switch it off with
  `slowRequest: false` if that hurts.
- **Errors under HTTP 200.** The Action API reports a failed or refused read as an `error` body
  with status 200. The client turns every such body into a rejection, on `action` and on `getJson`
  for `/w/api.php` URLs. It is never read as "has none".
- **403 starts no pause.** It means the client is refused (usually the User-Agent), which waiting
  does not fix. The error message says so.
- **Timeouts name the host.** A `TimeoutError` from this client names the host that did not answer.

The limits are enforced per client instance. Several processes or devices behind one IP address
share the provider's budget, and the library cannot see that.

Raise a limit only when you have an agreement with the Wikimedia Foundation that allows it.

## Errors

| Error                                        | When                                                                                                                                                                                                                                                                                               |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`                                | Creating a client with a missing or non-compliant User-Agent, no `fetch`, or an invalid limit, timeout, back-off or pause value. Those raised for this module's own options carry `provider: 'wikimedia'`.                                                                                         |
| `TypeError`                                  | A URL that is not https on wikidata.org, wikipedia.org, wikimedia.org or a subdomain; a `host` that is not one of them; an unknown `priority`. Before any request.                                                                                                                                 |
| `RangeError`                                 | A per-request `timeoutMs` that is not a positive finite number. Before any request.                                                                                                                                                                                                                |
| `RateLimitError`                             | HTTP 429, HTTP 503, an Action body `ratelimited` / `maxlag` (its `status` stays 200), or a request not sent because a pause lasts longer than `maxCooldownWaitMs` (its `status` is 429 although no response exists). `retryAfterMs` carries the server's own figure, or what is left of the pause. |
| `HttpError`                                  | 403, 408, every other 5xx and every other 4xx; 404 on `action`.                                                                                                                                                                                                                                    |
| `WikimediaApiError`                          | Any other Action API `error` body. Carries the API's `code` (`no-such-entity`, …) and the `host`.                                                                                                                                                                                                  |
| `TimeoutError`, `NetworkError`, `ParseError` | No complete answer in time, a failed connection, an ok answer that is not JSON.                                                                                                                                                                                                                    |

`getJson` resolves `null` only for HTTP 404, the definitive "no such page / no data".

## Unverified against the live API

No request was sent to a Wikimedia host while this library was built or tested. The limits above
are the published ones, read on 2026-12-09; Wikimedia describes the API rate limits as new in 2026
and subject to experimentation and change. Check the linked pages before you rely on a number.

## Terms

- [Wikimedia Foundation User-Agent Policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy):
  identify your client with name, version and contact; never send a browser's User-Agent from a
  script.
- [Wikimedia APIs: rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits): 200
  requests a minute for unauthenticated requests with a compliant User-Agent, 10 without.
- [Robot policy](https://wikitech.wikimedia.org/wiki/Robot_policy): Action API concurrency 1 and
  REST concurrency 3 for unauthenticated clients, fewer than 5 requests a second, honour
  `Retry-After` on a 429 (otherwise wait at least 5 seconds or back off exponentially), wait 5
  seconds after a request that took more than 1 second to serve.
- High-volume and commercial users are referred to Wikimedia Enterprise.
- This library is not affiliated with or endorsed by the Wikimedia Foundation.
