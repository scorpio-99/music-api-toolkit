import {
	DAY_MS,
	DEFAULT_BACKOFF_MAX_DELAY_MS,
	DEFAULT_TIMEOUT_MS,
	HOUR_MS,
	assertBaseUrl,
	assertKnownFields,
	configFailure,
	nonNegativeInteger,
	nonNegativeNumber,
	optionalObject,
	orDefault,
	positiveInteger,
	positiveNumber,
	queueBound,
	resolveStaleOnError,
	safeLogger,
} from '../core/internal';
import type {
	Cache,
	Fail,
	FetchLike,
	Logger,
	StaleAnswerEvent,
	StaleOnError,
	StallBreakerOptions,
} from '../core/internal';
import { COLLAPSE_UPSELL_FIELDS } from './arguments';
import { TICKETMASTER_PROVIDER } from './errors';
import { GENRE_RULE_FIELDS, resolveGenreRules } from './genre-conflict';
import type { ResolvedGenreRules, TicketmasterGenreRules } from './genre-conflict';
import { PICK_FIELDS } from './images';
import type {
	TicketmasterArtistRef,
	TicketmasterCollapseUpsellOptions,
	TicketmasterImageSelection,
	TicketmasterQuotaSnapshot,
	TicketmasterRateLimitEvent,
} from './model';
import { DEFAULT_BASE_URL } from './params';
import { TICKETMASTER_TRIBUTE_PATTERN } from './tribute';

/** The Discovery API's "Music" segment. */
export const TICKETMASTER_MUSIC_SEGMENT_ID = 'KZFzniwnSyZfZ7v7nJ';

export interface TicketmasterRateLimitConfig {
	/** Dispatches per sliding second, a whole number >= 1. Default 2: the published figures
	 *  disagree (5 in the getting-started text, 2 in the FAQ), and this is the conservative
	 *  one. */
	requestsPerSecond?: number | undefined;
	/** Minimum gap between the starts of two dispatches, in ms. Default
	 *  `ceil(1000 / requestsPerSecond)`. Observed: the per-second policy smooths per
	 *  sub-second slice, so a full window fired back to back is itself a burst and is rejected
	 *  although the count is in budget. The core limiter adds its safety margin
	 *  (`DEFAULT_RATE_MARGIN_MS`) to a positive gap and to the one-second window. */
	minIntervalMs?: number | undefined;
	/** The least pause of every lane after a per-second 429, in ms (the shared pause is the
	 *  longer of this and the one `retry` sets). Default 1000. */
	spikeCooldownMs?: number | undefined;
	/** The same after a 429 with no classifiable body. Default 1500. */
	unknownCooldownMs?: number | undefined;
	/** Quota block when a day-budget 429 carries no usable reset, in ms. Default 30 min. */
	quotaBlockFallbackMs?: number | undefined;
}

/** When one request is sent again. Every re-send is a call against the day budget (assumed:
 *  the budget counts every request). ONE loop counts both kinds of re-send: a request is sent
 *  at most `max(attempts, throttleAttempts)` times in all. */
export interface TicketmasterRetryConfig {
	/** Sends of one request that ends in a 5xx, a timeout or a network failure, the first
	 *  included. A whole number >= 1. Default 2; 1 never re-sends. A request that timed out
	 *  while still queued (`maxQueueMs`) was never sent and is not sent again. */
	attempts?: number | undefined;
	/** The wait before the first such re-send, in ms; it doubles per attempt (plus up to
	 *  500 ms of jitter). A `Retry-After` the answer names replaces it. Default 500. */
	baseDelayMs?: number | undefined;
	/** The longest wait before any re-send, in ms, and the longest a request waits for the
	 *  shared pause after a throttle answer: a request that would wait longer is not sent but
	 *  refused (`RateLimitError` with `retryAfterMs`), and an answer whose `Retry-After`
	 *  exceeds it is not re-sent. Default 10 000. */
	maxDelayMs?: number | undefined;
	/** Sends of one request that is answered with a per-second or unclassified 429, the first
	 *  included (a spent day quota is never re-sent). A whole number >= 1. Default 4. */
	throttleAttempts?: number | undefined;
	/** After such a 429 EVERY request of the client pauses (one pause for the instance, not one
	 *  per request): for the `Retry-After` when the answer names one, else for this figure in
	 *  ms, doubling with each further throttle answer (answers to requests sent before the
	 *  pause began do not double it) up to `maxDelayMs`; at least the cool-down of
	 *  `rateLimit`. Default 2000. */
	throttleBaseDelayMs?: number | undefined;
}

/** How long each kind of answer is kept, in ms. `0`: fetched, never stored (for
 *  `maxStaleMs`: no copy ever answers a failure). A negative, non-finite or non-number value,
 *  and `null`, are a `ConfigError`; `undefined` is the default. */
export interface TicketmasterTtlConfig {
	/** Event lists (by attraction, location, venue) and venue counts. Default 3 h. */
	eventsMs?: number | undefined;
	/** A single event by id, and its remembered "gone"; also how long an event read in a list
	 *  answers `getEvent` without a request. Default 3 h. */
	eventMs?: number | undefined;
	/** Keyword searches (events, attractions, venues); instance memory only. Default 3 h. */
	searchMs?: number | undefined;
	/** Attractions: a single one (`getAttraction`) and the candidates behind
	 *  `resolveAttraction`. Default 7 d: this library treats an attraction record (an act's
	 *  name, ids and classification) as not being Event Content, so the 24-hour ceiling is not
	 *  applied to it. That is this library's reading of the terms, which do not define the
	 *  phrase; a caller who reads them otherwise sets 24 h or less. */
	attractionsMs?: number | undefined;
	/** An EMPTY candidate list. Default 24 h: an artist gains an attraction with a tour. */
	attractionMissMs?: number | undefined;
	/** An empty keyword-fallback result. Default 6 h. */
	emptyArtistEventsMs?: number | undefined;
	/** Venues: lists near a point and single venues. Default 6 h, at most 24 h (`ConfigError`
	 *  above it): the terms do not say whether a venue record is Event Content, so this
	 *  library applies the ceiling to it. */
	venuesMs?: number | undefined;
	/** How old a stored copy may be to answer a FAILED request. Default 24 h, which is also the
	 *  most (`ConfigError` above it: the copy is Event Content); 0 = never. Never applies after
	 *  a 401 or 403 or to a stored miss; which reads it applies to is `staleOnError` (by
	 *  default not to one with `refresh`). */
	maxStaleMs?: number | undefined;
}

/** The longest an answer holding Event Content is kept or served, 24 hours. The rule it
 *  encodes: the provider's terms say not to "Cache or store any Event Content other than for
 *  reasonable periods in order to provide the service you are providing" and name no figure;
 *  24 hours is this library's ceiling for that phrase, not a number from the terms. The Event Content TTLs and `ttl.maxStaleMs` are refused above it (`ConfigError`), and
 *  nothing the client holds in memory answers a read past it. */
export const TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS = DAY_MS;

/** The most decimal places a coordinate is sent with: 6 is about 0.1 m, finer than any
 *  position a venue or a device has. */
export const TICKETMASTER_MAX_COORDINATE_DECIMALS = 6;

/** The caller's source of an artist's genres (`getArtistGenres`). */
export type TicketmasterArtistGenreSource = (
	artist: Readonly<TicketmasterArtistRef>,
) => Promise<readonly string[]> | readonly string[];

export interface TicketmasterClientConfig {
	/** REQUIRED: the caller's own Discovery API key. The library ships none. It is sent as the
	 *  `apikey` query parameter (the API's only form) and appears nowhere else. */
	apiKey: string;
	/** Default: the platform `fetch`. */
	fetch?: FetchLike | undefined;
	/** Default: an in-memory cache of this client's own. `false`: nothing is stored, neither in
	 *  a cache nor in the client's own memory (search memo, event index); concurrent identical
	 *  calls still share one request. */
	cache?: Cache | false | undefined;
	/** Default: silent. A logger that throws never fails a read. */
	logger?: Logger | undefined;
	/** The clock of the client's own memory (event index, search memo), of the "upcoming"
	 *  filter and of the age the client stamps on what it stores, epoch ms. Default
	 *  `Date.now`. A cache keeps its own clock (the default in-memory cache reads `Date.now`),
	 *  and the pacing of requests is not on it either: waits are measured on the runtime's
	 *  own clocks. */
	now?: (() => number) | undefined;
	/** The API root every request goes to, the API key with it. Default
	 *  'https://app.ticketmaster.com/discovery/v2'. Must be `https://host[:port][/path]`
	 *  without user name, password, query or fragment (`ConfigError` otherwise); trailing
	 *  slashes are dropped. `http:` only for a loopback host and only with
	 *  `allowLoopbackHttp`. */
	baseUrl?: string | undefined;
	/** Accept an `http:` `baseUrl` on a loopback host (`localhost`, `127.x.x.x`, `[::1]`): a
	 *  local test server or proxy. Default false. Every other host needs `https:`, so the key
	 *  never travels in clear text. */
	allowLoopbackHttp?: boolean | undefined;
	/** Discovery `locale`. Default '*', which returns the best locale per field (observed: with
	 *  a single locale, venues of events that cross ticketing systems come back without a
	 *  name). */
	locale?: string | undefined;
	/** Segment every events and attractions query is pinned to. Default
	 *  `TICKETMASTER_MUSIC_SEGMENT_ID`; `null` removes the pin (sports, theatre and film
	 *  listings then come back too). */
	segmentId?: string | null | undefined;
	/** Per-request timeout in ms, body read included, from the moment the request is sent: time
	 *  spent queued is not part of it (`maxQueueMs` bounds that). Greater than 0. Default
	 *  15 000. */
	timeoutMs?: number | undefined;
	/** The longest ONE request may wait for its turn (pacing, a shared pause) before it is sent.
	 *  A request still waiting then is taken out of the queue and rejects with `TimeoutError`
	 *  (`queued: true`), unsent and not re-sent. A positive number of ms, or `false` for no
	 *  bound. Default `false`. A read can set its own (`maxQueueMs` of the read options). */
	maxQueueMs?: number | false | undefined;
	/** After `failures` requests in a row that timed out or lost their connection, every
	 *  request is refused at once with `StalledError` (nothing sent) for `cooldownMs`; the next
	 *  request after that probes the host. Without it, reads queued behind a host that accepts
	 *  and never answers each cost their caller a full timeout, one after the other. Default
	 *  `{ failures: 2, cooldownMs: 10 000 }`; `false` switches it off. */
	stallBreaker?: StallBreakerOptions | false | undefined;
	/** The pacing of this instance's requests. Default: 2 per second, 500 ms apart (see the
	 *  fields). The budget belongs to the KEY (assumed: the server counts per key), so the
	 *  figures hold only when one instance uses it. */
	rateLimit?: TicketmasterRateLimitConfig | undefined;
	/** When a request is sent again. Default `{ attempts: 2, baseDelayMs: 500, maxDelayMs:
	 *  10 000, throttleAttempts: 4, throttleBaseDelayMs: 2000 }`. Kept low on purpose: every
	 *  re-send spends a unit of the day budget. */
	retry?: TicketmasterRetryConfig | undefined;
	/** Defaults are hours on purpose (event data changes on a daily cadence). The fields that
	 *  hold Event Content, or that this library treats as holding it (`eventsMs`, `eventMs`,
	 *  `searchMs`, `emptyArtistEventsMs`, `venuesMs`, `maxStaleMs`), are refused with a
	 *  `ConfigError` above 24 h. An unknown field is a `ConfigError` as well. */
	ttl?: TicketmasterTtlConfig | undefined;
	/** Decimal places coordinates are rounded to, in the REQUEST and in the cache key alike.
	 *  Default 2 (about 1.1 km). A whole number from 0 to `TICKETMASTER_MAX_COORDINATE_DECIMALS`
	 *  (6); anything else is a `ConfigError`. */
	coordinateDecimals?: number | undefined;
	/** Fold upsell / VIP sibling listings into their standard event on every list answer.
	 *  Default true. `false` returns the listings as the API publishes them. */
	collapseUpsells?: boolean | TicketmasterCollapseUpsellOptions | undefined;
	/** Which images an event, venue or attraction keeps. Default 'all'. With picks only the
	 *  picked images are kept: a 200-event page is mostly image arrays. */
	images?: TicketmasterImageSelection | undefined;
	/** The word lists of the same-name guard. Default `TICKETMASTER_DEFAULT_GENRE_RULES`, which
	 *  are ENGLISH genre names: with genres in another language the guard never rejects until
	 *  the lists name them (see `TicketmasterGenreRules`). A field given here replaces the
	 *  default list of that field. */
	genreRules?: TicketmasterGenreRules | undefined;
	/** Names of tribute and cover acts, which the attraction resolve never picks by name.
	 *  Default `TICKETMASTER_TRIBUTE_PATTERN` (English and French billing habits, a starting
	 *  selection); `null` treats no candidate as a tribute act. Not part of any cache key: the
	 *  verdict is never stored. */
	tributePattern?: RegExp | null | undefined;
	/** Genres of the asking artist, for the same-name guard. Default: none; without it and
	 *  without `artist.genres` the guard has no signal and never rejects. A rejection (or a
	 *  throw) rejects `resolveAttraction`; an answer that is not an array counts as no genres. */
	getArtistGenres?: TicketmasterArtistGenreSource | undefined;
	/** Called for every response that carries rate-limit headers. Default: none. Like every
	 *  callback here it may be `async`; what it throws or rejects with is logged (`warn`) and
	 *  never fails the read. */
	onQuota?: ((quota: TicketmasterQuotaSnapshot) => unknown) | undefined;
	/** Called for every 429, after classification, before any retry or throw. Default: none. */
	onRateLimit?: ((event: TicketmasterRateLimitEvent) => unknown) | undefined;
	/**
	 * Default: none. Called every time a read is answered from a stored copy because its
	 * request failed (see `ttl.maxStaleMs`), before that read resolves: the one signal that an
	 * answer is not the API's present state. Once per request that failed and once per later
	 * read the same copy answers while the failure is held; callers that joined one request
	 * share its one call. Never called for a fresh cache hit or for a failure that surfaces (by
	 * default that is every failed read with `refresh`).
	 *
	 * The event's `provider` is `'ticketmaster'`; its `kind` names the stored answer that stood
	 * in, an open list: `events:list`, `events:page`, `event`, `venue-counts`, `venues:near`,
	 * `venue`, `attraction`, `attraction-candidates`, `artist-keyword-events`. One call can
	 * report several (a list read in chunks, the candidates and the events behind
	 * `getEventsForArtist`).
	 */
	onStale?: ((event: StaleAnswerEvent) => unknown) | undefined;
	/** Which failed reads a stored copy may answer (the package-wide `StaleOnError` rule).
	 *  Default `'reads'`: a read without `refresh`; a failed `refresh` surfaces.
	 *  `'reads-and-refresh'`: a failed `refresh` is answered from the stored copy too, for a
	 *  reload that keeps showing what it had. `'never'`: every failure surfaces. In every mode
	 *  the copy is at most `ttl.maxStaleMs` old (24 hours at most), never answers after a 401
	 *  or 403, is never a stored miss, and `onStale` is told. The searches kept in instance
	 *  memory (`searchEvents`/`listEvents` with a `keyword`, `searchAttractions`,
	 *  `searchVenues`) are never answered stale; the attraction candidates and the keyword
	 *  fallback of `getEventsForArtist` are cache entries and are. Anything else is a
	 *  `ConfigError`. */
	staleOnError?: StaleOnError | undefined;
	/** Events asked for by the ONE request of the keyword fallback of `getEventsForArtist`.
	 *  Default 50. A whole number from 1 to 200, the API's page size range (`ConfigError`
	 *  otherwise). The search matches titles, venues and descriptions, and only the events
	 *  with the artist in their lineup are kept: a smaller page is a lighter answer that can
	 *  miss dates of a common name (the result then says `truncated`), a larger one sees more
	 *  of them for the same one call. Part of the cache key. */
	keywordFallbackPageSize?: number | undefined;
}

export interface ResolvedTicketmasterConfig {
	apiKey: string;
	/** Guarded: calling it never throws. */
	logger: Logger;
	now: () => number;
	/** `false` with `cache: false`: the client's own memory keeps nothing either. */
	keep: boolean;
	baseUrl: string;
	locale: string;
	segmentId: string | null;
	timeoutMs: number;
	maxQueueMs: number | false;
	stallBreaker: StallBreakerOptions | false | undefined;
	rateLimit: Required<TicketmasterRateLimitConfig>;
	retry: Required<TicketmasterRetryConfig>;
	ttl: Required<TicketmasterTtlConfig>;
	coordinateDecimals: number;
	collapseUpsells: boolean | TicketmasterCollapseUpsellOptions;
	images: TicketmasterImageSelection;
	genreRules: ResolvedGenreRules;
	tributePattern: RegExp | null;
	getArtistGenres: TicketmasterArtistGenreSource | undefined;
	onQuota: ((quota: TicketmasterQuotaSnapshot) => unknown) | undefined;
	onRateLimit: ((event: TicketmasterRateLimitEvent) => unknown) | undefined;
	onStale: ((event: StaleAnswerEvent) => unknown) | undefined;
	staleOnError: StaleOnError;
	keywordFallbackPageSize: number;
}

const fail: Fail = configFailure(TICKETMASTER_PROVIDER);

const CONFIG_FIELDS: readonly string[] = [
	'apiKey',
	'fetch',
	'cache',
	'logger',
	'now',
	'baseUrl',
	'allowLoopbackHttp',
	'locale',
	'segmentId',
	'timeoutMs',
	'maxQueueMs',
	'stallBreaker',
	'rateLimit',
	'retry',
	'ttl',
	'coordinateDecimals',
	'collapseUpsells',
	'images',
	'genreRules',
	'tributePattern',
	'getArtistGenres',
	'onQuota',
	'onRateLimit',
	'onStale',
	'staleOnError',
	'keywordFallbackPageSize',
];
const RATE_LIMIT_FIELDS: readonly string[] = [
	'requestsPerSecond',
	'minIntervalMs',
	'spikeCooldownMs',
	'unknownCooldownMs',
	'quotaBlockFallbackMs',
];
const RETRY_FIELDS: readonly string[] = [
	'attempts',
	'baseDelayMs',
	'maxDelayMs',
	'throttleAttempts',
	'throttleBaseDelayMs',
];
const TTL_FIELDS: readonly string[] = [
	'eventsMs',
	'eventMs',
	'searchMs',
	'attractionsMs',
	'attractionMissMs',
	'emptyArtistEventsMs',
	'venuesMs',
	'maxStaleMs',
];

/** A duration: zero or above, `fallback` when left out. */
function durationMs(name: string, value: number | null | undefined, fallback: number): number {
	return nonNegativeNumber(fail, name, orDefault(fail, name, value, fallback));
}

/** A duration that holds Event Content: at most 24 hours. */
function eventContentMs(name: string, value: number | null | undefined, fallback: number): number {
	const resolved = durationMs(name, value, fallback);
	if (resolved > TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS) {
		fail(
			`\`${name}\` exceeds this library's 24-hour ceiling for Event Content (the provider's terms name no figure).`,
		);
	}
	return resolved;
}

/** A count of at least one, `fallback` when left out. */
function count(name: string, value: number | null | undefined, fallback: number): number {
	return positiveInteger(fail, name, orDefault(fail, name, value, fallback));
}

function wordList(name: string, value: unknown): void {
	if (value === undefined) return;
	if (!Array.isArray(value) || value.some((word) => typeof word !== 'string')) {
		fail(`\`${name}\` must be an array of strings.`);
	}
}

function genreRules(value: TicketmasterGenreRules | undefined): ResolvedGenreRules {
	const rules = optionalObject(fail, 'genreRules', value, GENRE_RULE_FIELDS);
	wordList('genreRules.discriminativeMarkers', rules?.discriminativeMarkers);
	wordList('genreRules.stopWords', rules?.stopWords);
	const groups: unknown = rules?.aliasGroups;
	if (groups !== undefined) {
		if (!Array.isArray(groups)) fail('`genreRules.aliasGroups` must be an array of arrays of strings.');
		for (const group of groups as unknown[]) wordList('genreRules.aliasGroups[]', group ?? null);
	}
	return resolveGenreRules(rules);
}

function rateLimit(value: TicketmasterRateLimitConfig | undefined): Required<TicketmasterRateLimitConfig> {
	const group = optionalObject(fail, 'rateLimit', value, RATE_LIMIT_FIELDS);
	const requestsPerSecond = count('rateLimit.requestsPerSecond', group?.requestsPerSecond, 2);
	return {
		requestsPerSecond,
		minIntervalMs: durationMs(
			'rateLimit.minIntervalMs',
			group?.minIntervalMs,
			Math.ceil(1000 / requestsPerSecond),
		),
		spikeCooldownMs: durationMs('rateLimit.spikeCooldownMs', group?.spikeCooldownMs, 1000),
		unknownCooldownMs: durationMs('rateLimit.unknownCooldownMs', group?.unknownCooldownMs, 1500),
		quotaBlockFallbackMs: durationMs(
			'rateLimit.quotaBlockFallbackMs',
			group?.quotaBlockFallbackMs,
			30 * 60 * 1000,
		),
	};
}

function retry(value: TicketmasterRetryConfig | undefined): Required<TicketmasterRetryConfig> {
	const group = optionalObject(fail, 'retry', value, RETRY_FIELDS);
	return {
		attempts: count('retry.attempts', group?.attempts, 2),
		baseDelayMs: durationMs('retry.baseDelayMs', group?.baseDelayMs, 500),
		maxDelayMs: durationMs('retry.maxDelayMs', group?.maxDelayMs, DEFAULT_BACKOFF_MAX_DELAY_MS),
		throttleAttempts: count('retry.throttleAttempts', group?.throttleAttempts, 4),
		throttleBaseDelayMs: durationMs('retry.throttleBaseDelayMs', group?.throttleBaseDelayMs, 2000),
	};
}

function ttl(value: TicketmasterTtlConfig | undefined): Required<TicketmasterTtlConfig> {
	const group = optionalObject(fail, 'ttl', value, TTL_FIELDS);
	return {
		eventsMs: eventContentMs('ttl.eventsMs', group?.eventsMs, 3 * HOUR_MS),
		eventMs: eventContentMs('ttl.eventMs', group?.eventMs, 3 * HOUR_MS),
		searchMs: eventContentMs('ttl.searchMs', group?.searchMs, 3 * HOUR_MS),
		attractionsMs: durationMs('ttl.attractionsMs', group?.attractionsMs, 7 * DAY_MS),
		attractionMissMs: durationMs('ttl.attractionMissMs', group?.attractionMissMs, DAY_MS),
		emptyArtistEventsMs: eventContentMs(
			'ttl.emptyArtistEventsMs',
			group?.emptyArtistEventsMs,
			6 * HOUR_MS,
		),
		venuesMs: eventContentMs('ttl.venuesMs', group?.venuesMs, 6 * HOUR_MS),
		maxStaleMs: eventContentMs('ttl.maxStaleMs', group?.maxStaleMs, DAY_MS),
	};
}

function coordinateDecimals(value: number | undefined): number {
	const resolved = nonNegativeInteger(
		fail,
		'coordinateDecimals',
		orDefault(fail, 'coordinateDecimals', value, 2),
	);
	if (resolved > TICKETMASTER_MAX_COORDINATE_DECIMALS) {
		fail(
			`\`coordinateDecimals\` must be a whole number from 0 to ${String(TICKETMASTER_MAX_COORDINATE_DECIMALS)}.`,
		);
	}
	return resolved;
}

function keywordFallbackPageSize(value: number | undefined): number {
	const resolved = count('keywordFallbackPageSize', value, 50);
	if (resolved > 200) fail('`keywordFallbackPageSize` must be a whole number from 1 to 200.');
	return resolved;
}

function nonEmptyString(name: string, value: unknown, fallback: string): string {
	if (value === undefined) return fallback;
	if (typeof value !== 'string' || value.trim() === '') fail(`\`${name}\` must be a non-empty string.`);
	return value;
}

function optionalFunction<T>(name: string, value: T | undefined): T | undefined {
	if (value !== undefined && typeof value !== 'function') fail(`\`${name}\` must be a function.`);
	return value;
}

function isRegExp(value: unknown): value is RegExp {
	return Object.prototype.toString.call(value) === '[object RegExp]';
}

function optionalRegExp(name: string, value: unknown): void {
	if (value !== undefined && !isRegExp(value)) fail(`\`${name}\` must be a RegExp.`);
}

function optionalBoolean(name: string, value: unknown): void {
	if (value !== undefined && typeof value !== 'boolean') fail(`\`${name}\` must be true or false.`);
}

function segmentId(value: unknown): string | null {
	if (value === undefined) return TICKETMASTER_MUSIC_SEGMENT_ID;
	if (value !== null && typeof value !== 'string') fail('`segmentId` must be a string or null.');
	return value;
}

function tributePattern(value: unknown): RegExp | null {
	if (value === undefined) return TICKETMASTER_TRIBUTE_PATTERN;
	if (value !== null && !isRegExp(value)) fail('`tributePattern` must be a RegExp or null.');
	return value;
}

function collapseUpsells(
	value: boolean | TicketmasterCollapseUpsellOptions | undefined,
): boolean | TicketmasterCollapseUpsellOptions {
	if (value === undefined) return true;
	if (typeof value === 'boolean') return value;
	const options = optionalObject(fail, 'collapseUpsells', value, COLLAPSE_UPSELL_FIELDS);
	if (options === undefined) fail('`collapseUpsells` must be true, false or an object.');
	optionalRegExp('collapseUpsells.upsellPattern', options.upsellPattern);
	optionalRegExp('collapseUpsells.addOnPattern', options.addOnPattern);
	optionalBoolean('collapseUpsells.dropOrphanAddOns', options.dropOrphanAddOns);
	return options;
}

/** One image pick, checked field by field: a wrong one would surface only inside a read. */
function imagePick(where: string, pick: unknown): void {
	if (typeof pick !== 'object' || pick === null || Array.isArray(pick)) {
		fail(`\`${where}\` must be an object.`);
	}
	assertKnownFields(fail, `${where}.`, pick, PICK_FIELDS);
	const { minWidth, maxWidth, outOfBand, ratio, prefer, excludeFallback } = pick as Record<string, unknown>;
	for (const [field, width] of [
		['minWidth', minWidth],
		['maxWidth', maxWidth],
	] as const) {
		if (width !== undefined && (typeof width !== 'number' || Number.isNaN(width) || width < 0)) {
			fail(`\`${where}.${field}\` must be a non-negative number.`);
		}
	}
	if (outOfBand !== undefined && outOfBand !== 'nearest' && outOfBand !== 'none') {
		fail(`\`${where}.outOfBand\` must be 'nearest' or 'none'.`);
	}
	if (prefer !== undefined && prefer !== 'largest' && prefer !== 'smallest') {
		fail(`\`${where}.prefer\` must be 'largest' or 'smallest'.`);
	}
	if (
		ratio !== undefined &&
		typeof ratio !== 'string' &&
		!(Array.isArray(ratio) && ratio.every((entry) => typeof entry === 'string'))
	) {
		fail(`\`${where}.ratio\` must be a string or an array of strings.`);
	}
	optionalBoolean(`${where}.excludeFallback`, excludeFallback);
}

function images(value: TicketmasterImageSelection | undefined): TicketmasterImageSelection {
	if (value === undefined) return 'all';
	if (value === 'all' || value === 'none') return value;
	const picks: unknown = value;
	if (!Array.isArray(picks)) fail("`images` must be 'all', 'none' or an array of image picks.");
	picks.forEach((pick: unknown, index) => {
		imagePick(`images[${String(index)}]`, pick);
	});
	return value;
}

/** The callbacks of the configuration, each a function or left out. */
function callbacks(
	config: TicketmasterClientConfig,
): Pick<ResolvedTicketmasterConfig, 'getArtistGenres' | 'onQuota' | 'onRateLimit' | 'onStale'> {
	return {
		getArtistGenres: optionalFunction('getArtistGenres', config.getArtistGenres),
		onQuota: optionalFunction('onQuota', config.onQuota),
		onRateLimit: optionalFunction('onRateLimit', config.onRateLimit),
		onStale: optionalFunction('onStale', config.onStale),
	};
}

/** Where and how requests go: the root, the locale and segment, the time bounds, the stall
 *  breaker. */
function requests(
	config: TicketmasterClientConfig,
): Pick<
	ResolvedTicketmasterConfig,
	'baseUrl' | 'locale' | 'segmentId' | 'timeoutMs' | 'maxQueueMs' | 'stallBreaker'
> {
	optionalBoolean('allowLoopbackHttp', config.allowLoopbackHttp);
	if (config.stallBreaker === null) fail('`stallBreaker` must be an object or false.');
	if (config.baseUrl === null) fail('`baseUrl` must be a string; leave it out for the default.');
	return {
		baseUrl: assertBaseUrl(config.baseUrl ?? DEFAULT_BASE_URL, {
			provider: TICKETMASTER_PROVIDER,
			allowLoopbackHttp: config.allowLoopbackHttp === true,
		}),
		locale: nonEmptyString('locale', config.locale, '*'),
		segmentId: segmentId(config.segmentId),
		timeoutMs: positiveNumber(
			fail,
			'timeoutMs',
			orDefault(fail, 'timeoutMs', config.timeoutMs, DEFAULT_TIMEOUT_MS),
		),
		maxQueueMs: queueBound(fail, 'maxQueueMs', orDefault(fail, 'maxQueueMs', config.maxQueueMs, false)),
		stallBreaker: config.stallBreaker,
	};
}

/** Validates the configuration and fills in the defaults. The key is checked here, when the
 *  factory runs: a client without one would answer every call with a 401. */
export function resolveTicketmasterConfig(config: TicketmasterClientConfig): ResolvedTicketmasterConfig {
	const apiKey = typeof config?.apiKey === 'string' ? config.apiKey.trim() : '';
	if (apiKey === '') fail('`apiKey` is required: pass your own Discovery API key.');
	assertKnownFields(fail, '', config, CONFIG_FIELDS);
	const now = config.now === undefined ? Date.now : config.now;
	if (typeof now !== 'function') fail('`now` must be a function returning epoch milliseconds.');
	const logger: unknown = config.logger;
	if (logger !== undefined && (typeof logger !== 'object' || logger === null)) {
		fail('`logger` must be an object with `debug` and `warn`; leave it out for silence.');
	}
	return {
		apiKey,
		logger: safeLogger(config.logger),
		now,
		keep: config.cache !== false,
		...requests(config),
		rateLimit: rateLimit(config.rateLimit),
		retry: retry(config.retry),
		ttl: ttl(config.ttl),
		coordinateDecimals: coordinateDecimals(config.coordinateDecimals),
		collapseUpsells: collapseUpsells(config.collapseUpsells),
		images: images(config.images),
		genreRules: genreRules(config.genreRules),
		tributePattern: tributePattern(config.tributePattern),
		...callbacks(config),
		staleOnError: resolveStaleOnError(config.staleOnError, 'reads', TICKETMASTER_PROVIDER),
		keywordFallbackPageSize: keywordFallbackPageSize(config.keywordFallbackPageSize),
	};
}
