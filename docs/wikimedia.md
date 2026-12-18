# wikimedia

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
```

The one request gate for every Wikimedia host: `www.wikidata.org`, every `*.wikipedia.org` and
`wikimedia.org` (the pageviews API). It checks the format of the User-Agent you give it and sends
it, paces the requests of one client instance, pauses when a host throttles, and refuses requests
to a host that stopped answering. Every limit is an option.

The `wikidata` and `wikipedia` modules send all their requests through a client created here, and
the [identity bridge](identity.md) reads through those two. **Create one per process and pass the
same instance to every module.** The limits are counted per instance; two instances send two full
shares.

The module also holds the table of Wikipedia edition names (`wikipediaEditionSubdomain`,
`wikipediaEditionLanguage`) that the modules above it share.

The names this page uses from core (errors and their guards, `Cache`, `Logger`, `RequestPriority`,
`QueueTicket`, `StaleAnswerEvent`, …) are documented in [core.md](core.md); the root entry exports
them too.

Contents:

- [Usage](#usage)
- [Configuration](#configuration)
- [Methods](#methods)
- [Edition names](#edition-names)
- [Behaviour and the provider rule behind it](#behaviour-and-the-provider-rule-behind-it)
- [Errors](#errors)
- [Known limitations](#known-limitations)
- [Unverified against the live API](#unverified-against-the-live-api)
- [Terms](#terms)
- [Exports](#exports)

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
import { createQueueTicket } from 'music-api-toolkit';
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const wikimedia = createWikimediaClient({
  userAgent: 'my-app/1.0.0 (https://example.org/contact)',
});

// An Action API read; `format=json` and `origin=*` are added.
const info = await wikimedia.action<{ query?: { pages?: unknown[] } }>('en.wikipedia.org', {
  action: 'query',
  prop: 'info',
  titles: 'Example',
  formatversion: '2',
});

// Any https URL on wikidata.org, wikipedia.org or wikimedia.org. HTTP 404 resolves `null`.
// One ticket for both requests of this call: the second keeps the call's place in the queue.
const ticket = createQueueTicket();
const summary = await wikimedia.getJson<{ extract?: string }>(
  'https://en.wikipedia.org/api/rest_v1/page/summary/Example',
  { priority: 'high', timeoutMs: 8_000, ticket, maxQueueMs: 20_000 },
);
const other = await wikimedia.getJson<{ extract?: string }>(
  'https://en.wikipedia.org/api/rest_v1/page/summary/Music',
  { priority: 'high', ticket },
);

console.log(info.query?.pages?.length, summary?.extract, other?.extract);
```

The limits and pauses are configuration; these are the defaults written out:

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const tuned = createWikimediaClient({
  userAgent: 'my-app/1.0.0 (https://example.org/contact)',
  timeoutMs: 15_000,
  maxQueueMs: false,
  limits: {
    actionConcurrency: 1,
    restConcurrency: 2,
    metricsConcurrency: 1,
    minIntervalMs: 250,
    requestsPerSecond: 4,
    requestsPerMinute: 180,
    maxConcurrent: false,
  },
  throttle: { baseDelayMs: 5_000, maxDelayMs: 60_000, maxPauseMs: 300_000, maxWaitMs: 10_000 },
  stallBreaker: { failures: 2, cooldownMs: 10_000 },
  slowRequest: { thresholdMs: 1_000, pauseMs: 5_000 },
});
```

## Configuration

`createWikimediaClient(config)` takes a `WikimediaClientConfig`:

| Option         | Default                                | Meaning                                                                                                                                 |
| -------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `userAgent`    | required                               | `name/version (contact)` as a string, or `UserAgentParts` (`{ name, version, contact }`). Sent as `User-Agent` and as `Api-User-Agent`. |
| `fetch`        | platform `fetch`                       | Any `FetchLike`, looked up when the factory runs.                                                                                       |
| `logger`       | silent                                 | A `Logger`. A logger that throws or rejects never fails a request.                                                                      |
| `timeoutMs`    | `15000`                                | Budget of one request, headers and body, from the moment it is sent. The wait for its turn is not part of it.                           |
| `maxQueueMs`   | `false`                                | The longest a request waits for its turn before it is sent; `false`: no bound. Each read may set its own.                               |
| `stallBreaker` | `{ failures: 2, cooldownMs: 10000 }`   | `StallBreakerOptions`, one breaker per lane; `false` switches it off.                                                                   |
| `limits`       | see below                              | `WikimediaLimitsConfig`: concurrency per lane and the request budgets.                                                                  |
| `throttle`     | see below                              | `ThrottleOptions`: the pause after a throttle answer.                                                                                   |
| `slowRequest`  | `{ thresholdMs: 1000, pauseMs: 5000 }` | `WikimediaSlowRequestConfig`, the Action-lane pause after a slow request; `false` switches it off.                                      |

The client sorts every request into one of three **lanes** by its URL: the Action lane
(`/w/api.php` on any host), the metrics lane (`wikimedia.org/api/rest_v1/metrics/…`, pageviews
included) and the REST lane (everything else). Each lane has its own concurrency and its own
spacing; the budgets count across all three.

`limits` (`WikimediaLimitsConfig`):

| Field                | Default | Meaning                                                                                                       |
| -------------------- | ------- | ------------------------------------------------------------------------------------------------------------- |
| `actionConcurrency`  | `1`     | Requests at once on the Action lane, counted across every host, wikidata.org included.                        |
| `restConcurrency`    | `2`     | Requests at once on the REST lane. With `metricsConcurrency` 1 the two stay at the published REST limit of 3. |
| `metricsConcurrency` | `1`     | Requests at once on the metrics lane, counted with `restConcurrency` against the REST limit of 3.             |
| `minIntervalMs`      | `250`   | Start-to-start spacing inside one lane, between requests as sent. `0` switches it off.                        |
| `requestsPerSecond`  | `4`     | Requests started in any span of one second, all lanes together. A positive integer or `false`.                |
| `requestsPerMinute`  | `180`   | Requests started in any span of one minute, all lanes together. A positive integer or `false`.                |
| `maxConcurrent`      | `false` | Requests at once across all lanes. `false`: none beyond the lane ceilings (4 with the defaults).              |

`throttle` (core's `ThrottleOptions`):

| Field         | Default  | Meaning                                                                                                |
| ------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `baseDelayMs` | `5000`   | The pause after a throttle answer that names no `Retry-After`. A non-negative number; it has no floor. |
| `maxDelayMs`  | `60000`  | The ceiling of that pause, which doubles per consecutive throttle answer.                              |
| `maxPauseMs`  | `300000` | The longest pause one answer can start, whatever its `Retry-After` says. A positive number.            |
| `maxWaitMs`   | `10000`  | A request that would wait longer than this for a pause to end is refused unsent. `0` never waits.      |

`slowRequest` (`WikimediaSlowRequestConfig`): `thresholdMs` (default `1000`) and `pauseMs`
(default `5000`), both non-negative numbers. On the Action lane only, a request that took longer
than `thresholdMs` holds the lane's next request back for `pauseMs`.

The factory throws `ConfigError` (`provider: 'wikimedia'`, message prefixed `wikimedia:`) for:

- a configuration that is not an object, or an option name it does not know (at the top level and
  inside `limits`, `throttle`, `stallBreaker` and `slowRequest`; the message lists the known ones);
- a missing or non-compliant User-Agent, a browser-like or HTTP-library string (see
  [core.md](core.md)), and no `fetch` in the runtime;
- `null` for any option or field (leave it out for the default), a `logger` that is not an object,
  and a `limits`, `throttle` or `slowRequest` that is not an object (`slowRequest` may be `false`);
- an invalid value: the concurrencies are positive integers; the two budgets and `maxConcurrent`
  positive integers or `false`; `minIntervalMs` and the `throttle` and `slowRequest` durations
  non-negative numbers; `timeoutMs` and `throttle.maxPauseMs` positive numbers; `maxQueueMs` a
  positive number or `false`.

The spacings and windows are kept by core's rate limiter, which adds a few milliseconds to each
(its margin against coarse clocks and early timers).

Per-request options (`WikimediaReadOptions`):

| Option       | Default      | Meaning                                                                                                             |
| ------------ | ------------ | ------------------------------------------------------------------------------------------------------------------- |
| `priority`   | `'normal'`   | A `RequestPriority`: `'high'` for a read a person waits on, `'normal'` for bulk reads, `'low'` for background work. |
| `timeoutMs`  | the client's | Overrides the client's `timeoutMs` for this request. A positive number.                                             |
| `ticket`     | none         | A `QueueTicket` from `createQueueTicket()`: the call this request belongs to.                                       |
| `maxQueueMs` | the client's | Overrides the client's `maxQueueMs`: a positive number, or `false` for no bound.                                    |

A freed lane slot and every turn of the shared budgets go to a waiter of the highest priority.
Within a priority, requests are served in the order of their call (the first time the queue saw
the request's ticket), then in the order they arrived; a request without a ticket is placed like
a call of its own. Pass one ticket to every request of one call, and a call that sends several
requests one after the other keeps its place instead of queueing behind every call that started
after it. A priority that has waiters and has seen others served for 10 seconds gets the next
turn (core's ageing, `DEFAULT_AGING_MS`). A running request is never pre-empted.

## Methods

| Method                              | Resolves                    | Notes                                                                                                 |
| ----------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------- |
| `getJson<T>(url, options?)`         | `T`, or `null` for HTTP 404 | Any https URL on wikidata.org, wikipedia.org, wikimedia.org or a subdomain. The lane follows the URL. |
| `action<T>(host, params, options?)` | `T`                         | An Action API read on `host`. `params` is an object of strings.                                       |

- `T` defaults to `unknown`; the client does not check the shape of the body.
- `getJson` sorts `/w/api.php` into the Action lane also with a doubled leading slash or a
  trailing path (the server routes them to the same endpoint), and reads an Action API `error`
  body on such a URL as a failure, like `action` does.
- `action` takes a host name without scheme or path (`www.wikidata.org`, `en.wikipedia.org`). It
  adds `format=json` and `origin=*`, which a caller cannot override. HTTP 404 rejects here: the
  endpoint itself is missing, which says nothing about a page.
- Both make one attempt: nothing is retried in this module. Neither sends a conditional header.
- A slot is held for the request and for reading its body.

## Edition names

A Wikipedia edition has a subdomain (`zh-min-nan.wikipedia.org`), a Wikidata site id
(`zh_min_nanwiki`) and a content language code (`nan`), and for some editions they differ. This
module holds the one table of those editions; `wikidata`, `wikipedia` and `identity` read it from
here, so a configured code means the same edition everywhere. The table is a selection of the
known cases: an edition missing from it is read as if its names were one.

| Helper                               | Does                                                                                                           |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `wikipediaEditionSubdomain(edition)` | The subdomain a code names: `be-x-old` → `be-tarask`, `nb` → `no`, every other code as written. No validation. |
| `wikipediaEditionLanguage(edition)`  | The language code of the edition's content. What a Wikidata label or search language is asked with.            |

`wikipediaEditionLanguage` maps `als` → `gsw`, `bh` → `bho`, `zh-classical` → `lzh`,
`zh-min-nan` → `nan`, `zh-yue` → `yue`, `bat-smg` → `sgs`, `fiu-vro` → `vro`, `roa-rup` → `rup`,
`no` and `nb` → `nb`, `simple` → `en`, and returns the subdomain for every other edition.

## Behaviour and the provider rule behind it

The provider rules quoted here are the ones linked under [Terms](#terms). Every limit is a default
you can override, and every count is kept by one client instance on the device's clock.

**User-Agent.** The Wikimedia User-Agent policy requires a client name, a version and a contact;
requests without one, or with a generic one, are answered with HTTP 403, and a browser's
User-Agent must never be copied.

- The factory checks the format: it refuses to create a client without a string of that shape,
  and refuses browser-like and HTTP-library strings. Whether the name and the contact are really
  yours is not something the library can check.
- The string is sent as `User-Agent` and as `Api-User-Agent`. A browser drops the first from a
  request made by a page; the second is the header Wikimedia reads in its place.

**Concurrency.** The published concurrency limits for unauthenticated clients are 1 on the Action
API and 3 on the REST API.

- The Action lane runs 1 request at a time, counted across every host: this library reads the
  limit as one for all hosts, not one per host.
- The REST lane runs 2 and the metrics lane 1, so the REST-style endpoints together have at most
  3 requests under way. This library counts the metrics endpoints under the REST limit; raising
  either lane takes the sum above it.
- With the defaults up to 4 requests are under way at once (1 Action, 3 REST-style).
  `limits.maxConcurrent` puts one ceiling over all lanes, for a caller with a budget of its own
  (a metered connection, a device that should hold few sockets open). The lane ceilings still hold
  below it, and a freed place goes by priority to a request that already has its lane's turn.
- A cold start is slow by design: many Action reads in a row run one after the other. The caches
  of the modules above hide that after the first run.

**Second and minute budgets.** The published limits are below 5 requests a second, and 200
requests a minute for unauthenticated requests with a compliant User-Agent (10 without).

- `requestsPerSecond` (default 4) and `requestsPerMinute` (default 180) count across all three
  lanes, for any span of a second or a minute, wherever it begins. The per-lane spacing alone
  would not bound the client: three lanes at 250 ms each could start twelve requests a second.
- The minute default is a tenth below 200 on purpose: the server counts on its own clock and by
  arrival, so a full minute sent here can arrive as more than 200 in a minute there, and
  everything else behind the same address counts against the same figure.
- Either budget takes `false`, for a client whose pace is set elsewhere (an authenticated or
  agreed rate, a proxy that paces). This library does not check what you send then.

**429 and 503.** The provider asks a client to honour `Retry-After` on a 429, and otherwise to
wait at least 5 seconds or back off exponentially.

- A 429, a 503, and an Action API body with the code `ratelimited` or `maxlag`, reject with
  `RateLimitError` and pause every lane. The rejected request is not sent again.
- A `Retry-After` is honoured. Without one the pause is `throttle.baseDelayMs` (5 seconds) and
  doubles per consecutive throttle answer up to `throttle.maxDelayMs` (60 seconds), starting at
  the base again after the first answer that is not a throttle. Answers to requests that were
  already under way when the pause began count as the same burst and do not double it again.
- One answer starts a pause of at most `throttle.maxPauseMs` (5 minutes), whatever its
  `Retry-After` says: a mistaken header naming a date years ahead would otherwise close the client
  for the life of the process. The rejected request's error carries the server's own figure.
- A request is not parked for longer than `throttle.maxWaitMs` (10 seconds): while a longer pause
  is in force it rejects with `RateLimitError` at once, unsent, so a screen can show its failure
  state instead of hanging. The exception is a request already queued for its lane slot: it is
  refused when the request before it in the lane ends, up to that one's `timeoutMs` later. A
  shorter pause is waited out.

**Slow requests.** The provider's rules ask a client to wait 5 seconds after a request that took
more than 1 second to serve.

- This library applies that rule on the Action lane only (its reading of the rule; REST and
  metrics requests start no such pause): a request there that took longer than
  `slowRequest.thresholdMs` holds the lane's next one back for `slowRequest.pauseMs`.
- The client can only measure its own round trip, from the send to the parsed body. Connection
  set-up and a slow link count as serving time, and so does a request that timed out or lost its
  connection after the threshold. On a link where every Action request takes over a second, every
  one is followed by a 5-second pause: a series of Action reads then costs about 6 seconds a
  request. `slowRequest: false` switches the rule off at your own responsibility.

**Stalls.** A request that times out costs its caller the full `timeoutMs`, and every request
queued behind it in the same lane costs its caller the same again.

- After `stallBreaker.failures` (2) requests of one lane in a row timed out or lost their
  connection, that lane refuses every request with `StalledError` for `stallBreaker.cooldownMs`
  (10 seconds), without sending it. Afterwards the next request is sent; if it stalls too, the
  lane closes again at once.
- The lanes break separately: a hanging Action API does not close the REST lane.
- On a flaky link two timeouts in a row can trip the breaker while the host is fine. Keep
  `cooldownMs` short, or switch the breaker off with `stallBreaker: false`.

**Queue bound.** `maxQueueMs` bounds the time a request waits for its turn (lane slot, spacing,
budgets, a pause). A request not sent by then is taken out of the queue and rejects with
`TimeoutError` (`queued: true`). Without it (the default) the 181st request of a minute waits for
the minute to end.

**Errors under HTTP 200.** The Action API reports a failed or refused read as an `error` body
with status 200. The client turns every such body into a rejection, on `action` and on `getJson`
for Action API URLs. It is never read as "has none".

**403 starts no pause.** It means the client is refused, usually for its User-Agent, which waiting
does not fix. The message says to check the User-Agent. Whether Wikimedia also answers bursts
with 403 is not something the policy as read says, and the message does not claim it (see
[Unverified against the live API](#unverified-against-the-live-api)).

**Timeouts name the host.** A `TimeoutError` from this client names the host that did not answer.

The limits are counted per client instance. A second instance, another process, or other devices
behind one IP address share the provider's budget, and the library cannot see that.

With the defaults the client stays within the published concurrency, per-second and per-minute
limits for unauthenticated requests, and honours `Retry-After`; it applies the slow-request rule
on the Action lane only. The library does not check a raised value against the published limits.
Wikimedia points high-volume and commercial users to Wikimedia Enterprise.

## Errors

| Error               | When                                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`       | From the factory, see [Configuration](#configuration).                                                                                                                          |
| `TypeError`         | Before any request: a URL or `host` that is not https on a Wikimedia host, invalid `params`, options that are not an object, an unknown `priority`, a `ticket` that is not one. |
| `RangeError`        | Before any request: a per-request `timeoutMs` or `maxQueueMs` out of range (`null` included).                                                                                   |
| `RateLimitError`    | A throttle answer, or a request refused unsent during a long pause. See below.                                                                                                  |
| `StalledError`      | The lane's stall breaker is open; nothing was sent. `retryAfterMs`: what is left of the cool-down.                                                                              |
| `TimeoutError`      | No complete answer within `timeoutMs` (`queued: false`), or not sent within `maxQueueMs` (`queued: true`).                                                                      |
| `HttpError`         | 403, 408, every other 4xx and 5xx; 404 on `action`.                                                                                                                             |
| `WikimediaApiError` | Any other Action API `error` body. Carries `host` and the API's `code`, cut to 200 characters, or `'unknown'` when the body names none.                                         |
| `NetworkError`      | A failed connection.                                                                                                                                                            |
| `ParseError`        | An ok answer whose body is not JSON.                                                                                                                                            |

`RateLimitError` covers:

- HTTP 429 and 503: `retryAfterMs` is the server's figure when the answer named a usable
  `Retry-After`, else `undefined`;
- an Action API body `ratelimited` or `maxlag`: `status` stays 200 and `code` names the body's
  code;
- a request not sent because a pause lasts longer than `throttle.maxWaitMs`: `status` is 429
  although no response exists, and `retryAfterMs` is what is left of the pause.

Use the guards (`isRateLimitError`, `isStalledError`, `isTimeoutError`, `isWikimediaApiError`, …)
rather than `instanceof`, which holds within one copy of the package only.
`isWikimediaApiError(value, code?)` with a code tests for that Action API code.

Every message this module raises starts with `wikimedia:`. `getJson` resolves `null` only for
HTTP 404, the definitive "no such page / no data".

## Known limitations

- The limits are per client instance; nothing is shared between instances or processes.
- No request is re-sent: a caller that wants a second attempt makes a second call.
- There is no cancellation (`signal`) option.
- The slow-request rule measures the client's round trip, not the server's serving time.

## Unverified against the live API

This module's tests run against a stub `fetch`; none of them sends a request to a Wikimedia host.

- The limits above are the published ones, read on 2026-12-09; Wikimedia describes the API rate
  limits as new in 2026 and subject to experimentation and change. Check the linked pages before
  you rely on a number.
- Whether the provider counts requests to the metrics endpoints toward its REST concurrency is
  not stated in those pages as read; this library counts them so.
- That Wikimedia answers bursts, not only a missing or generic User-Agent, with 403 is an
  observation, not part of the policy as read.
- The edition table behind `wikipediaEditionLanguage`: that each listed edition is served from
  its subdomain, and that Wikidata holds labels under each language code. `no` → `nb` and
  `simple` → `en` are the two entries the table is certain of. The site id `be_x_oldwiki` of the
  edition at `be-tarask.wikipedia.org` is taken from Wikimedia documentation.

## Terms

As read on 2026-12-09 from the documents linked below. This is a summary, not legal advice, and
nothing here says that a particular use is permitted.

The documents:
[Wikimedia Foundation User-Agent Policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy),
[Wikimedia APIs: rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits),
[robot policy](https://wikitech.wikimedia.org/wiki/Robot_policy).

- A User-Agent with the client's name, version and a contact (URL or e-mail address) is required;
  requests without one, or with a generic one, fail with HTTP 403. Never copy a browser's
  User-Agent. JavaScript in a browser cannot set the header and uses `Api-User-Agent`.
- 200 requests a minute for unauthenticated requests with a compliant User-Agent, 10 without.
- For unauthenticated clients: Action API concurrency 1, REST API concurrency 3, below 5 requests
  a second.
- Honour `Retry-After` on a 429; otherwise wait at least 5 seconds or back off exponentially.
- After a request that takes more than 1 second to serve, wait 5 seconds before the next.
- The rate limits are described as new in 2026 and subject to experimentation and change.
- High-volume and commercial users are referred to Wikimedia Enterprise.

You are bound by these documents as they stand when you use the service; read them yourself.

This library is unofficial: it is not affiliated with, endorsed or sponsored by the Wikimedia
Foundation. Wikipedia and Wikidata are trademarks of their respective owners. Other names are
trademarks of their respective owners.

## Exports

Everything `music-api-toolkit/wikimedia` exports (the root entry re-exports the same names).

### Factory

- `createWikimediaClient`: `(config: WikimediaClientConfig) => WikimediaClient`; the one client for
  every Wikimedia host.

### Client type

- `WikimediaClient`: the object the factory returns: `getJson` and `action`.

### Config and option types

- `WikimediaClientConfig`: the factory's options (`userAgent`, `fetch`, `logger`, `timeoutMs`,
  `maxQueueMs`, `stallBreaker`, `limits`, `throttle`, `slowRequest`).
- `WikimediaLimitsConfig`: the `limits` object: three lane concurrencies, `minIntervalMs`,
  `requestsPerSecond`, `requestsPerMinute`, `maxConcurrent`.
- `WikimediaSlowRequestConfig`: the `slowRequest` object: `thresholdMs`, `pauseMs`.
- `WikimediaReadOptions`: per-request options: `priority`, `timeoutMs`, `ticket`, `maxQueueMs`.

### Helpers

- `wikipediaEditionSubdomain`: an edition code → its `*.wikipedia.org` subdomain.
- `wikipediaEditionLanguage`: an edition code → the language code of its content.

### Errors

- `WikimediaApiError`: an Action API `error` body; carries `code` and `host`.
- `WikimediaApiErrorOptions`: the constructor options of `WikimediaApiError` (`code`, `host`, plus
  those of `MusicApiError`).
- `isWikimediaApiError`: `(value, code?) => value is WikimediaApiError`; brand-based, so it works
  across copies of the package; with `code`, only an error that carries that code.
