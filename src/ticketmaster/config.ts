import {
	ConfigError,
	DEFAULT_BACKOFF_MAX_DELAY_MS,
	DEFAULT_TIMEOUT_MS,
	assertBaseUrl,
	resolveStaleOnError,
	silentLogger,
} from '../core/internal';
import type { Cache, FetchLike, Logger, StaleOnError, StallBreakerOptions } from '../core/internal';
import { guardLogger } from './callback';
import { TICKETMASTER_PROVIDER } from './errors';
import { resolveTicketmasterGenreRules } from './genre-conflict';
import type { ResolvedTicketmasterGenreRules, TicketmasterGenreRules } from './genre-conflict';
import { DEFAULT_BASE_URL } from './params';
import { TICKETMASTER_TRIBUTE_PATTERN } from './tribute';
import type {
	TicketmasterArtistRef,
	TicketmasterCollapseUpsellOptions,
	TicketmasterImageSelection,
	TicketmasterQuotaSnapshot,
	TicketmasterRateLimitEvent,
	TicketmasterStaleEvent,
} from './model';

/** The Discovery API's "Music" segment. */
export const TICKETMASTER_MUSIC_SEGMENT_ID = 'KZFzniwnSyZfZ7v7nJ';

const HOUR_MS = 60 * 60 * 1000;

export interface TicketmasterRateLimitConfig {
	/** Dispatches per sliding second. Default 2: the published figures disagree (5 in the
	 *  getting-started text, 2 in the FAQ), and this is the conservative one. */
	maxPerSecond?: number;
	/** Minimum gap between two dispatches. Default `ceil(1000 / maxPerSecond)`. The per-second
	 *  policy smooths per sub-second slice, so a full window fired back to back is itself a
	 *  burst and is rejected although the count is in budget. The core limiter adds its safety
	 *  margin (`DEFAULT_RATE_MARGIN_MS`) to a positive gap and to the one-second window. */
	minSpacingMs?: number;
	/** The least pause of every lane after a per-second 429 (the shared pause is the longer of
	 *  this and the one `retry` sets). Default 1000. */
	spikeCooldownMs?: number;
	/** The same after a 429 with no classifiable body. Default 1500. */
	unknownCooldownMs?: number;
	/** Quota block when a day-budget 429 carries no usable reset. Default 30 min. */
	quotaBlockFallbackMs?: number;
}

/** When one request is sent again. Every re-send is a counted call against the day budget.
 *  ONE loop counts both kinds of re-send: a request is sent at most `max(attempts,
 *  throttleAttempts)` times in all. */
export interface TicketmasterRetryConfig {
	/** Sends of one request that ends in a 5xx, a timeout or a network failure, the first
	 *  included. A whole number >= 1. Default 2; 1 never re-sends. A request that timed out
	 *  while still queued (`maxQueueMs`) was never sent and is not sent again. */
	attempts: number;
	/** The wait before the first such re-send; it doubles per attempt (plus up to 500 ms of
	 *  jitter). A `Retry-After` the answer names replaces it. Default 500. */
	baseDelayMs: number;
	/** The longest wait before any re-send, and the longest a request waits for the shared
	 *  pause after a throttle answer: a request that would wait longer is not sent but refused
	 *  (`RateLimitError` with `retryAfterMs`), and an answer whose `Retry-After` exceeds it is
	 *  not re-sent. Default 10 000. */
	maxDelayMs: number;
	/** Sends of one request that is answered with a per-second or unclassified 429, the first
	 *  included (a spent day quota is never re-sent). A whole number >= 1. Default 4. */
	throttleAttempts: number;
	/** After such a 429 EVERY request of the client pauses (one pause for the instance, not one
	 *  per request): for the `Retry-After` when the answer names one, else for this figure,
	 *  doubling with each further throttle answer (answers to requests sent before the pause
	 *  began do not double it) up to `maxDelayMs`; at least the cool-down of `rateLimit`.
	 *  Default 2000. */
	throttleBaseDelayMs: number;
}

export interface TicketmasterTtlConfig {
	/** Event lists (by attraction, location, venue) and venue counts. Default 3 h. */
	eventsMs: number;
	/** A single event by id, and its remembered "gone"; also how long an event read in a list
	 *  answers `getEvent` without a request. Default 3 h. */
	eventMs: number;
	/** Keyword searches (events, attractions, venues); instance memory only. Default 3 h. */
	searchMs: number;
	/** Attraction candidates behind `resolveAttraction`. Default 7 d: this library treats an
	 *  attraction record (an act's name, ids and classification) as not being Event Content, so
	 *  the 24-hour ceiling is not applied to it. That is this library's reading of the terms,
	 *  which do not define the phrase; a caller who reads them otherwise sets 24 h or less. */
	attractionCandidatesMs: number;
	/** An EMPTY candidate list. Default 24 h: an artist gains an attraction with a tour. */
	attractionMissMs: number;
	/** An empty keyword-fallback result. Default 6 h. */
	emptyArtistEventsMs: number;
	/** Venue lists near a point, single venues, single attractions. Default 6 h, at most 24 h
	 *  (`ConfigError` above it): the terms do not say whether a venue record is Event Content,
	 *  so this library applies the ceiling to it. */
	venuesMs: number;
	/** How old a stored copy may be to answer a FAILED request. Default 24 h, which is also the
	 *  most (`ConfigError` above it: the copy is Event Content); 0 = never. Never applies after
	 *  a 401 or 403 or to a stored miss; which reads it applies to is `staleOnError` (by
	 *  default not to one with `refresh`). */
	maxStaleMs: number;
}

/** The longest an answer holding Event Content is kept or served, 24 hours. The rule it
 *  encodes: the provider's terms allow caching Event Content "for reasonable periods" only and
 *  name no figure; 24 hours is this library's ceiling for that phrase, not a number from the
 *  terms. The Event Content TTLs and `ttl.maxStaleMs` are refused above it (`ConfigError`), and
 *  nothing the client holds in memory answers a read past it. */
export const TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The most decimal places a coordinate is sent with: 6 is about 0.1 m, finer than any
 *  position a venue or a device has. */
export const TICKETMASTER_MAX_COORDINATE_DECIMALS = 6;

export interface TicketmasterClientConfig {
	/** REQUIRED: the caller's own Discovery API key. The library ships none. It is sent as the
	 *  `apikey` query parameter (the API's only form) and appears nowhere else. */
	apiKey: string;
	/** Default: the platform `fetch`. */
	fetch?: FetchLike;
	/** Default: an in-memory cache of this client's own. `false`: nothing is stored, neither in
	 *  a cache nor in the client's own memory (search memo, event index, package memo);
	 *  concurrent identical calls still share one request. */
	cache?: Cache | false;
	/** Default: silent. A logger that throws never fails a read. */
	logger?: Logger;
	/** The clock of the client's own memory (event index, package memo, search memo), of the
	 *  "upcoming" filter and of the age the client stamps on what it stores, epoch ms. Default
	 *  `Date.now`. A cache keeps its own clock (the default in-memory cache reads `Date.now`),
	 *  and the pacing of requests is not on it either: waits are measured on the runtime's
	 *  own clocks. */
	now?: () => number;
	/** The API root every request goes to, the API key with it. Default
	 *  'https://app.ticketmaster.com/discovery/v2'. Must be `https://host[:port][/path]`
	 *  without user name, password, query or fragment (`ConfigError` otherwise); trailing
	 *  slashes are dropped. `http:` only for a loopback host and only with
	 *  `allowLoopbackHttp`. */
	baseUrl?: string;
	/** Accept an `http:` `baseUrl` on a loopback host (`localhost`, `127.x.x.x`, `[::1]`): a
	 *  local test server or proxy. Default false. Every other host needs `https:`, so the key
	 *  never travels in clear text. */
	allowLoopbackHttp?: boolean;
	/** Discovery `locale`. Default '*': with a single locale, venues of events that cross
	 *  ticketing systems come back without a name. `*` returns the best locale per field. */
	locale?: string;
	/** Segment every events and attractions query is pinned to. Default
	 *  `TICKETMASTER_MUSIC_SEGMENT_ID`; `null` removes the pin (sports, theatre and film
	 *  listings then come back too). */
	segmentId?: string | null;
	/** Per-request timeout, body read included, from the moment the request is sent: time
	 *  spent queued is not part of it (`maxQueueMs` bounds that). Greater than 0. Default
	 *  15 000. */
	timeoutMs?: number;
	/** The longest ONE request may wait for its turn (pacing, a shared pause) before it is sent.
	 *  A request still waiting then is taken out of the queue and rejects with `TimeoutError`
	 *  (`queued: true`), unsent and not re-sent. A positive number of ms, or `false` for no
	 *  bound. Default `false`. A read can set its own (`maxQueueMs` of the read options). */
	maxQueueMs?: number | false;
	/** After `failures` requests in a row that timed out or lost their connection, every
	 *  request is refused at once with `StalledError` (nothing sent) for `cooldownMs`; the next
	 *  request after that probes the host. Without it, reads queued behind a host that accepts
	 *  and never answers each cost their caller a full timeout, one after the other. Default
	 *  `{ failures: 2, cooldownMs: 10 000 }`; `false` switches it off. */
	stallBreaker?: StallBreakerOptions | false;
	/** The pacing of this instance's requests. Default: 2 per second, 500 ms apart (see the
	 *  fields). The budget belongs to the KEY, so the figures hold only when one instance uses
	 *  it. */
	rateLimit?: TicketmasterRateLimitConfig;
	/** When a request is sent again. Default `{ attempts: 2, baseDelayMs: 500, maxDelayMs:
	 *  10 000, throttleAttempts: 4, throttleBaseDelayMs: 2000 }`. Kept low on purpose: every
	 *  re-send spends a unit of the day budget. */
	retry?: Partial<TicketmasterRetryConfig>;
	/** Defaults are hours on purpose (event data changes on a daily cadence). The fields that
	 *  hold Event Content, or that this library treats as holding it (`eventsMs`, `eventMs`,
	 *  `searchMs`, `emptyArtistEventsMs`, `venuesMs`, `maxStaleMs`), are refused with a
	 *  `ConfigError` above 24 h. An unknown field is a `ConfigError` as well. */
	ttl?: Partial<TicketmasterTtlConfig>;
	/** Decimal places coordinates are rounded to, in the REQUEST and in the cache key alike.
	 *  Default 2 (about 1.1 km). A whole number from 0 to `TICKETMASTER_MAX_COORDINATE_DECIMALS`
	 *  (6); anything else is a `ConfigError`. */
	coordinateDecimals?: number;
	/** Fold upsell / VIP sibling listings into their standard event on every list answer.
	 *  Default true. `false` returns the listings as the API publishes them. */
	collapseUpsells?: boolean | TicketmasterCollapseUpsellOptions;
	/** Which images an event, venue or attraction keeps. Default 'all'. With picks only the
	 *  picked images are kept: a 200-event page is mostly image arrays. */
	images?: TicketmasterImageSelection;
	/** The word lists of the same-name guard. Default `TICKETMASTER_DEFAULT_GENRE_RULES`, which
	 *  are ENGLISH genre names: with genres in another language the guard never rejects until
	 *  the lists name them (see `TicketmasterGenreRules`). A field given here replaces the
	 *  default list of that field. */
	genreRules?: Partial<TicketmasterGenreRules>;
	/** Names of tribute and cover acts, which the attraction resolve never picks by name.
	 *  Default `TICKETMASTER_TRIBUTE_PATTERN` (English and French billing habits, a starting
	 *  selection); `null` treats no candidate as a tribute act. Not part of any cache key: the
	 *  verdict is never stored. */
	tributePattern?: RegExp | null;
	/** Genres of the asking artist, for the same-name guard. Default: none; without it and
	 *  without `artist.genres` the guard has no signal and never rejects. A rejection (or a
	 *  throw) rejects `resolveAttraction`; an answer that is not an array counts as no genres. */
	getArtistGenres?: (artist: TicketmasterArtistRef) => Promise<readonly string[]>;
	/** Called for every response that carries rate-limit headers. Default: none. Like every
	 *  callback here it may be `async`; what it throws or rejects with is logged (`warn`) and
	 *  never fails the read. */
	onQuota?: (quota: TicketmasterQuotaSnapshot) => unknown;
	/** Called for every 429, after classification, before any retry or throw. Default: none. */
	onRateLimit?: (event: TicketmasterRateLimitEvent) => unknown;
	/** Default: none. Called every time a read is answered from a stored copy because its
	 *  request failed (see `ttl.maxStaleMs`), before that read resolves: the one signal that an answer is not the
	 *  API's present state. Once per request that failed and once per later read the same copy
	 *  answers while the failure is held; callers that joined one request share its one call.
	 *  Never called for a fresh cache hit or for a failure that surfaces (by default that is
	 *  every failed read with `refresh`). */
	onStale?: (event: TicketmasterStaleEvent) => unknown;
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
	staleOnError?: StaleOnError;
	/** Events asked for by the ONE request of the keyword fallback of `getEventsForArtist`.
	 *  Default 50. A whole number from 1 to 200, the API's page size range (`ConfigError`
	 *  otherwise). The search matches titles, venues and descriptions, and only the events
	 *  with the artist in their lineup are kept: a smaller page is a lighter answer that can
	 *  miss dates of a common name (the result then says `truncated`), a larger one sees more
	 *  of them for the same one call. Part of the cache key. */
	keywordFallbackPageSize?: number;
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
	retry: TicketmasterRetryConfig;
	ttl: TicketmasterTtlConfig;
	coordinateDecimals: number;
	collapseUpsells: boolean | TicketmasterCollapseUpsellOptions;
	images: TicketmasterImageSelection;
	genreRules: ResolvedTicketmasterGenreRules;
	tributePattern: RegExp | null;
	getArtistGenres?: (artist: TicketmasterArtistRef) => Promise<readonly string[]>;
	onQuota?: (quota: TicketmasterQuotaSnapshot) => unknown;
	onRateLimit?: (event: TicketmasterRateLimitEvent) => unknown;
	onStale?: (event: TicketmasterStaleEvent) => unknown;
	staleOnError: StaleOnError;
	keywordFallbackPageSize: number;
}

function fail(message: string): never {
	throw new ConfigError(`ticketmaster: ${message}`, { provider: TICKETMASTER_PROVIDER });
}

function nonNegative(name: string, value: number | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	if (!Number.isFinite(value) || value < 0) fail(`\`${name}\` must be a non-negative number.`);
	return value;
}

/** A duration that holds Event Content. */
function eventContentMs(name: string, value: number | undefined, fallback: number): number {
	const resolved = nonNegative(name, value, fallback);
	if (resolved > TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS) {
		fail(`\`${name}\` must not exceed 24 hours: Event Content may be kept for reasonable periods only.`);
	}
	return resolved;
}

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
	'maxPerSecond',
	'minSpacingMs',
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
	'attractionCandidatesMs',
	'attractionMissMs',
	'emptyArtistEventsMs',
	'venuesMs',
	'maxStaleMs',
];
const GENRE_RULE_FIELDS: readonly string[] = ['discriminativeMarkers', 'aliasGroups', 'stopWords'];
const COLLAPSE_UPSELL_FIELDS: readonly string[] = ['upsellPattern', 'addOnPattern', 'dropOrphanAddOns'];

/** An option under a name the client does not read is a mistake the caller cannot see: the
 *  default would apply without a word. */
function assertKnownFields(where: string, value: object, known: readonly string[]): void {
	for (const field of Object.keys(value)) {
		if (!known.includes(field)) {
			fail(`unknown option \`${where}${field}\`; the options are ${known.join(', ')}.`);
		}
	}
}

/** `value` when it is an object, `undefined` when it is left out; anything else is refused. */
function optionalObject<T extends object>(
	name: string,
	value: T | undefined,
	known: readonly string[],
): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		fail(`\`${name}\` must be an object.`);
	}
	assertKnownFields(`${name}.`, value, known);
	return value;
}

function wholeNumber(name: string, value: number | undefined, fallback: number): number {
	const resolved = nonNegative(name, value, fallback);
	if (!Number.isInteger(resolved)) fail(`\`${name}\` must be a whole number.`);
	return resolved;
}

function positiveInteger(name: string, value: number | undefined, fallback: number): number {
	const resolved = wholeNumber(name, value, fallback);
	if (resolved < 1) fail(`\`${name}\` must be a whole number of at least 1.`);
	return resolved;
}

function wordList(name: string, value: unknown): void {
	if (value === undefined) return;
	if (!Array.isArray(value) || value.some((word) => typeof word !== 'string')) {
		fail(`\`${name}\` must be an array of strings.`);
	}
}

function genreRules(rules: Partial<TicketmasterGenreRules> | undefined): ResolvedTicketmasterGenreRules {
	optionalObject('genreRules', rules, GENRE_RULE_FIELDS);
	wordList('genreRules.discriminativeMarkers', rules?.discriminativeMarkers);
	wordList('genreRules.stopWords', rules?.stopWords);
	const groups: unknown = rules?.aliasGroups;
	if (groups !== undefined) {
		if (!Array.isArray(groups)) fail('`genreRules.aliasGroups` must be an array of arrays of strings.');
		for (const group of groups as unknown[]) wordList('genreRules.aliasGroups[]', group ?? null);
	}
	return resolveTicketmasterGenreRules(rules);
}

function coordinateDecimals(value: number | undefined): number {
	const resolved = wholeNumber('coordinateDecimals', value, 2);
	if (resolved > TICKETMASTER_MAX_COORDINATE_DECIMALS) {
		fail(
			`\`coordinateDecimals\` must be a whole number from 0 to ${String(TICKETMASTER_MAX_COORDINATE_DECIMALS)}.`,
		);
	}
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
	const options = optionalObject('collapseUpsells', value, COLLAPSE_UPSELL_FIELDS);
	if (options === undefined) fail('`collapseUpsells` must be true, false or an object.');
	optionalRegExp('collapseUpsells.upsellPattern', options.upsellPattern);
	optionalRegExp('collapseUpsells.addOnPattern', options.addOnPattern);
	optionalBoolean('collapseUpsells.dropOrphanAddOns', options.dropOrphanAddOns);
	return options;
}

const PICK_FIELDS: readonly string[] = [
	'minWidth',
	'maxWidth',
	'outOfBand',
	'ratio',
	'prefer',
	'excludeFallback',
];

/** One image pick, checked field by field: a wrong one would surface only inside a read. */
function imagePick(where: string, pick: unknown): void {
	if (typeof pick !== 'object' || pick === null || Array.isArray(pick))
		fail(`\`${where}\` must be an object.`);
	assertKnownFields(`${where}.`, pick, PICK_FIELDS);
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

/** A bound on the time a request waits for its turn: a positive number (`Infinity` is no
 *  bound) or `false`. */
export function isQueueBound(value: unknown): value is number | false {
	return value === false || (typeof value === 'number' && value > 0);
}

function keywordFallbackPageSize(value: number | undefined): number {
	const resolved = positiveInteger('keywordFallbackPageSize', value, 50);
	if (resolved > 200) fail('`keywordFallbackPageSize` must be a whole number from 1 to 200.');
	return resolved;
}

/** Validates the configuration and fills in the defaults. The key is checked here, when the
 *  factory runs: a client without one would answer every call with a 401. */
export function resolveTicketmasterConfig(config: TicketmasterClientConfig): ResolvedTicketmasterConfig {
	const apiKey = typeof config?.apiKey === 'string' ? config.apiKey.trim() : '';
	if (apiKey === '') fail('`apiKey` is required: pass your own Discovery API key.');
	assertKnownFields('', config, CONFIG_FIELDS);
	const rateLimit = optionalObject('rateLimit', config.rateLimit, RATE_LIMIT_FIELDS);
	const retry = optionalObject('retry', config.retry, RETRY_FIELDS);
	const ttl = optionalObject('ttl', config.ttl, TTL_FIELDS);
	optionalBoolean('allowLoopbackHttp', config.allowLoopbackHttp);
	optionalFunction('getArtistGenres', config.getArtistGenres);
	optionalFunction('onQuota', config.onQuota);
	optionalFunction('onRateLimit', config.onRateLimit);
	optionalFunction('onStale', config.onStale);

	const maxPerSecond = rateLimit?.maxPerSecond ?? 2;
	if (!Number.isInteger(maxPerSecond) || maxPerSecond < 1) {
		fail('`rateLimit.maxPerSecond` must be a positive integer.');
	}
	const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		fail('`timeoutMs` must be a positive number.');
	}
	const maxQueueMs = config.maxQueueMs === undefined ? false : config.maxQueueMs;
	if (!isQueueBound(maxQueueMs)) fail('`maxQueueMs` must be a positive number or false.');
	if (config.stallBreaker === null) fail('`stallBreaker` must be an object or false.');
	const now = config.now ?? Date.now;
	if (typeof now !== 'function') fail('`now` must be a function returning epoch milliseconds.');

	return {
		apiKey,
		logger: guardLogger(config.logger ?? silentLogger),
		now,
		keep: config.cache !== false,
		baseUrl: assertBaseUrl(config.baseUrl ?? DEFAULT_BASE_URL, {
			provider: TICKETMASTER_PROVIDER,
			allowLoopbackHttp: config.allowLoopbackHttp === true,
		}),
		locale: nonEmptyString('locale', config.locale, '*'),
		segmentId: segmentId(config.segmentId),
		timeoutMs,
		maxQueueMs,
		stallBreaker: config.stallBreaker,
		rateLimit: {
			maxPerSecond,
			minSpacingMs: nonNegative(
				'rateLimit.minSpacingMs',
				rateLimit?.minSpacingMs,
				Math.ceil(1000 / maxPerSecond),
			),
			spikeCooldownMs: nonNegative('rateLimit.spikeCooldownMs', rateLimit?.spikeCooldownMs, 1000),
			unknownCooldownMs: nonNegative('rateLimit.unknownCooldownMs', rateLimit?.unknownCooldownMs, 1500),
			quotaBlockFallbackMs: nonNegative(
				'rateLimit.quotaBlockFallbackMs',
				rateLimit?.quotaBlockFallbackMs,
				30 * 60 * 1000,
			),
		},
		retry: {
			attempts: positiveInteger('retry.attempts', retry?.attempts, 2),
			baseDelayMs: nonNegative('retry.baseDelayMs', retry?.baseDelayMs, 500),
			maxDelayMs: nonNegative('retry.maxDelayMs', retry?.maxDelayMs, DEFAULT_BACKOFF_MAX_DELAY_MS),
			throttleAttempts: positiveInteger('retry.throttleAttempts', retry?.throttleAttempts, 4),
			throttleBaseDelayMs: nonNegative('retry.throttleBaseDelayMs', retry?.throttleBaseDelayMs, 2000),
		},
		ttl: {
			eventsMs: eventContentMs('ttl.eventsMs', ttl?.eventsMs, 3 * HOUR_MS),
			eventMs: eventContentMs('ttl.eventMs', ttl?.eventMs, 3 * HOUR_MS),
			searchMs: eventContentMs('ttl.searchMs', ttl?.searchMs, 3 * HOUR_MS),
			attractionCandidatesMs: nonNegative(
				'ttl.attractionCandidatesMs',
				ttl?.attractionCandidatesMs,
				7 * 24 * HOUR_MS,
			),
			attractionMissMs: nonNegative('ttl.attractionMissMs', ttl?.attractionMissMs, 24 * HOUR_MS),
			emptyArtistEventsMs: eventContentMs(
				'ttl.emptyArtistEventsMs',
				ttl?.emptyArtistEventsMs,
				6 * HOUR_MS,
			),
			venuesMs: eventContentMs('ttl.venuesMs', ttl?.venuesMs, 6 * HOUR_MS),
			maxStaleMs: eventContentMs('ttl.maxStaleMs', ttl?.maxStaleMs, 24 * HOUR_MS),
		},
		coordinateDecimals: coordinateDecimals(config.coordinateDecimals),
		collapseUpsells: collapseUpsells(config.collapseUpsells),
		images: images(config.images),
		genreRules: genreRules(config.genreRules),
		tributePattern: tributePattern(config.tributePattern),
		getArtistGenres: config.getArtistGenres,
		onQuota: config.onQuota,
		onRateLimit: config.onRateLimit,
		onStale: config.onStale,
		staleOnError: resolveStaleOnError(config.staleOnError, 'reads', TICKETMASTER_PROVIDER),
		keywordFallbackPageSize: keywordFallbackPageSize(config.keywordFallbackPageSize),
	};
}
