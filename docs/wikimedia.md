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
  { priority: 'high' },
);
```

## Configuration

`createWikimediaClient(config)`:

| Option                      | Default          | Meaning                                                                                                                                                  |
| --------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `userAgent`                 | required         | `name/version (contact)` as a string, or `{ name, version, contact }`. The contact is a URL or an e-mail address. `ConfigError` without a compliant one. |
| `fetch`                     | platform `fetch` | Any `FetchLike`.                                                                                                                                         |
| `logger`                    | silent           | `{ debug, warn }`.                                                                                                                                       |
| `timeoutMs`                 | `15000`          | Budget of one request, headers and body.                                                                                                                 |
| `limits.actionConcurrency`  | `1`              | Requests at once on the Action API (`/w/api.php`), counted across every host, wikidata.org included.                                                     |
| `limits.restConcurrency`    | `3`              | Requests at once on everything else (REST endpoints).                                                                                                    |
| `limits.metricsConcurrency` | `1`              | Requests at once on the metrics endpoints (`wikimedia.org/api/rest_v1/metrics/…`, pageviews included).                                                   |
| `limits.minIntervalMs`      | `250`            | Minimum start-to-start spacing inside a lane. `0` switches the spacing off.                                                                              |
| `limits.requestsPerMinute`  | `180`            | Rolling budget across all lanes.                                                                                                                         |
| `backoff.baseMs`            | `5000`           | Pause after a 429/503 that names no `Retry-After`; doubled per consecutive throttle.                                                                     |
| `backoff.maxMs`             | `60000`          | Ceiling of that pause. It returns to `baseMs` after the first answered request.                                                                          |
| `maxCooldownWaitMs`         | `10000`          | A request that would wait longer than this for a pause to end is not queued and not sent: it rejects with `RateLimitError` at once.                      |
| `slowRequest.thresholdMs`   | `1000`           | Action API only: a request answered slower than this holds the next one back.                                                                            |
| `slowRequest.pauseMs`       | `5000`           | For this long. `slowRequest: false` switches the rule off.                                                                                               |

Per-request options (`WikimediaRequestOptions`):

| Option      | Default      | Meaning                                                                                          |
| ----------- | ------------ | ------------------------------------------------------------------------------------------------ |
| `priority`  | `'normal'`   | `'high'` for a read a person is waiting on. A freed slot goes to the oldest `high` waiter first. |
| `timeoutMs` | the client's | Overrides the client's `timeoutMs` for this request.                                             |

## Methods

| Method                              | Resolves                    | Notes                                                                                                                                            |
| ----------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `getJson<T>(url, options?)`         | `T`, or `null` for HTTP 404 | The lane follows from the URL: `/w/api.php` is the Action lane, a metrics path on wikimedia.org the metrics lane, everything else the REST lane. |
| `action<T>(host, params, options?)` | `T`                         | An Action API read on `host`. HTTP 404 rejects here: the endpoint itself is missing, which says nothing about a page.                            |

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
- **Spacing and minute budget.** The policy asks for fewer than 5 requests a second and allows 200
  a minute with a compliant User-Agent. The defaults (4 a second per lane, 180 a minute) stay under
  both.
- **429 and 503.** `Retry-After` is honoured; without one the client waits at least 5 seconds and
  doubles the wait per consecutive throttle. The pause applies to every lane. An Action API body
  with the code `ratelimited` or `maxlag` is treated the same way.
- **Fail fast on a long pause.** A request is not parked for longer than `maxCooldownWaitMs`; it
  rejects with `RateLimitError`, so a screen can show its failure state instead of hanging.
- **Slow requests.** The robot policy asks a client to wait 5 seconds after a request that took
  more than 1 second to serve. The client can only measure the time to the complete answer, so a
  slow connection triggers the rule too; switch it off with `slowRequest: false` if that hurts.
- **Errors under HTTP 200.** The Action API reports a failed or refused read as an `error` body
  with status 200. The client turns every such body into a rejection, on `action` and on `getJson`
  for `/w/api.php` URLs. It is never read as "has none".
- **403 starts no pause.** It means the client is refused (usually the User-Agent), which waiting
  does not fix.

The limits are enforced per client instance. Several processes or devices behind one IP address
share the provider's budget, and the library cannot see that.

Raise a limit only when you have an agreement with the Wikimedia Foundation that allows it.

## Errors

| Error                                        | When                                                                                                      |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `ConfigError`                                | Creating a client with a missing or non-compliant User-Agent, no `fetch`, or an invalid limit.            |
| `TypeError`                                  | A URL that is not https on wikidata.org, wikipedia.org, wikimedia.org or a subdomain; before any request. |
| `RateLimitError`                             | HTTP 429, an Action body `ratelimited` / `maxlag`, or a pause longer than `maxCooldownWaitMs`.            |
| `HttpError`                                  | 403, 408, 5xx (503 also starts the pause) and every other 4xx; 404 on `action`.                           |
| `WikimediaApiError`                          | Any other Action API `error` body. Carries the API's `code` (`no-such-entity`, …) and the `host`.         |
| `TimeoutError`, `NetworkError`, `ParseError` | No complete answer in time, a failed connection, an ok answer that is not JSON.                           |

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
  `Retry-After`, wait after slow requests.
- High-volume and commercial users are referred to Wikimedia Enterprise.
- This library is not affiliated with or endorsed by the Wikimedia Foundation.
