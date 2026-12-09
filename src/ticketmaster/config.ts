import { ConfigError, DEFAULT_TIMEOUT_MS, silentLogger } from '../core/index';
import type { Cache, FetchLike, Logger } from '../core/index';
import { TICKETMASTER_PROVIDER } from './errors';
import { DEFAULT_BASE_URL } from './params';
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
	 *  burst and is rejected although the count is in budget. */
	minSpacingMs?: number;
	/** Pause of every lane after a per-second 429. Default 1000. */
	spikeCooldownMs?: number;
	/** Pause after a 429 with no classifiable body. Default 1500. */
	unknownCooldownMs?: number;
	/** Re-sends of one request after a non-quota 429. Default 3. */
	maxThrottleRetries?: number;
	/** Base of the linear wait between those re-sends (base × attempt). Default 2000. */
	throttleRetryBaseMs?: number;
	/** Quota block when a day-budget 429 carries no usable reset. Default 30 min. */
	quotaBlockFallbackMs?: number;
}

export interface TicketmasterTtlConfig {
	/** Event lists (by attraction, location, venue) and venue counts. Default 3 h. */
	eventsMs: number;
	/** A single event by id, and its remembered "gone"; also how long an event read in a list
	 *  answers `getEvent` without a request. Default 3 h. */
	eventMs: number;
	/** Keyword searches (events, attractions, venues); instance memory only. Default 3 h. */
	searchMs: number;
	/** Attraction candidates behind `resolveAttraction`. Default 7 d (attractions are not
	 *  Event Content). */
	attractionCandidatesMs: number;
	/** An EMPTY candidate list. Default 24 h: an artist gains an attraction with a tour. */
	attractionMissMs: number;
	/** An empty keyword-fallback result. Default 6 h. */
	emptyArtistEventsMs: number;
	/** Venue lists near a point, single venues, single attractions. Default 6 h. */
	venuesMs: number;
}

/** The longest an answer holding Event Content is kept or served, 24 hours. The rule it
 *  encodes: the provider's terms allow caching Event Content "for reasonable periods" only and
 *  name no figure; 24 hours is this library's ceiling for that phrase, not a number from the
 *  terms. The Event Content TTLs and `staleIfErrorMs` are refused above it (`ConfigError`). */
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
	/** Default: an in-memory cache of this client's own. `false` switches caching off
	 *  (concurrent identical calls still share one request). */
	cache?: Cache | false;
	/** Default: silent. */
	logger?: Logger;
	/** Default 'https://app.ticketmaster.com/discovery/v2'. */
	baseUrl?: string;
	/** Discovery `locale`. Default '*': with a single locale, venues of events that cross
	 *  ticketing systems come back without a name. `*` returns the best locale per field. */
	locale?: string;
	/** Segment every events and attractions query is pinned to. Default
	 *  `TICKETMASTER_MUSIC_SEGMENT_ID`; `null` removes the pin (sports, theatre and film
	 *  listings then come back too). */
	segmentId?: string | null;
	/** Per-request timeout. Default 15 000. */
	timeoutMs?: number;
	rateLimit?: TicketmasterRateLimitConfig;
	/** Re-sends after a 5xx, a timeout or a network failure. Default 1; 0 disables. Each one
	 *  spends a unit of the day budget. */
	transientRetries?: number;
	/** Defaults are hours on purpose (event data changes on a daily cadence). The ones that
	 *  hold Event Content (`eventsMs`, `eventMs`, `searchMs`, `emptyArtistEventsMs`) are refused
	 *  with a `ConfigError` above 24 h. */
	ttl?: Partial<TicketmasterTtlConfig>;
	/** How old a stored copy may be to answer a failed request. Default 24 h, which is also the
	 *  most (`ConfigError` above it); 0 = never. Never applies after a 401 or 403, to a read
	 *  with `refresh`, or to a stored miss. */
	staleIfErrorMs?: number;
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
	/** Genres of the asking artist, for the same-name guard. Without it and without
	 *  `artist.genres` the guard has no signal and never rejects. */
	getArtistGenres?: (artist: TicketmasterArtistRef) => Promise<readonly string[]>;
	/** Called for every response that carries rate-limit headers. */
	onQuota?: (quota: TicketmasterQuotaSnapshot) => void;
	/** Called for every 429, after classification, before any retry or throw. */
	onRateLimit?: (event: TicketmasterRateLimitEvent) => void;
	/** Called every time a read is answered from a stored copy because its request failed (see
	 *  `staleIfErrorMs`), before that read resolves: the one signal that an answer is not the
	 *  API's present state. Once per request that failed and once per later read the same copy
	 *  answers while the failure is held; callers that joined one request share its one call.
	 *  Never called for a fresh cache hit, for a read with `refresh`, or for a failure that
	 *  surfaces. */
	onStale?: (event: TicketmasterStaleEvent) => void;
}

export interface ResolvedTicketmasterConfig {
	apiKey: string;
	logger: Logger;
	baseUrl: string;
	locale: string;
	segmentId: string | null;
	timeoutMs: number;
	rateLimit: Required<TicketmasterRateLimitConfig>;
	transientRetries: number;
	ttl: TicketmasterTtlConfig;
	staleIfErrorMs: number;
	coordinateDecimals: number;
	collapseUpsells: boolean | TicketmasterCollapseUpsellOptions;
	images: TicketmasterImageSelection;
	getArtistGenres?: (artist: TicketmasterArtistRef) => Promise<readonly string[]>;
	onQuota?: (quota: TicketmasterQuotaSnapshot) => void;
	onRateLimit?: (event: TicketmasterRateLimitEvent) => void;
	onStale?: (event: TicketmasterStaleEvent) => void;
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

function wholeNumber(name: string, value: number | undefined, fallback: number): number {
	const resolved = nonNegative(name, value, fallback);
	if (!Number.isInteger(resolved)) fail(`\`${name}\` must be a whole number.`);
	return resolved;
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

/** Validates the configuration and fills in the defaults. The key is checked here, when the
 *  factory runs: a client without one would answer every call with a 401. */
export function resolveTicketmasterConfig(config: TicketmasterClientConfig): ResolvedTicketmasterConfig {
	const apiKey = typeof config?.apiKey === 'string' ? config.apiKey.trim() : '';
	if (apiKey === '') fail('`apiKey` is required: pass your own Discovery API key.');

	const maxPerSecond = config.rateLimit?.maxPerSecond ?? 2;
	if (!Number.isInteger(maxPerSecond) || maxPerSecond < 1) {
		fail('`rateLimit.maxPerSecond` must be a positive integer.');
	}
	const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) fail('`timeoutMs` must be a positive number.');

	return {
		apiKey,
		logger: config.logger ?? silentLogger,
		baseUrl: (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, ''),
		locale: config.locale ?? '*',
		segmentId: config.segmentId === undefined ? TICKETMASTER_MUSIC_SEGMENT_ID : config.segmentId,
		timeoutMs,
		rateLimit: {
			maxPerSecond,
			minSpacingMs: nonNegative(
				'rateLimit.minSpacingMs',
				config.rateLimit?.minSpacingMs,
				Math.ceil(1000 / maxPerSecond),
			),
			spikeCooldownMs: nonNegative(
				'rateLimit.spikeCooldownMs',
				config.rateLimit?.spikeCooldownMs,
				1000,
			),
			unknownCooldownMs: nonNegative(
				'rateLimit.unknownCooldownMs',
				config.rateLimit?.unknownCooldownMs,
				1500,
			),
			maxThrottleRetries: wholeNumber(
				'rateLimit.maxThrottleRetries',
				config.rateLimit?.maxThrottleRetries,
				3,
			),
			throttleRetryBaseMs: nonNegative(
				'rateLimit.throttleRetryBaseMs',
				config.rateLimit?.throttleRetryBaseMs,
				2000,
			),
			quotaBlockFallbackMs: nonNegative(
				'rateLimit.quotaBlockFallbackMs',
				config.rateLimit?.quotaBlockFallbackMs,
				30 * 60 * 1000,
			),
		},
		transientRetries: wholeNumber('transientRetries', config.transientRetries, 1),
		ttl: {
			eventsMs: eventContentMs('ttl.eventsMs', config.ttl?.eventsMs, 3 * HOUR_MS),
			eventMs: eventContentMs('ttl.eventMs', config.ttl?.eventMs, 3 * HOUR_MS),
			searchMs: eventContentMs('ttl.searchMs', config.ttl?.searchMs, 3 * HOUR_MS),
			attractionCandidatesMs: nonNegative(
				'ttl.attractionCandidatesMs',
				config.ttl?.attractionCandidatesMs,
				7 * 24 * HOUR_MS,
			),
			attractionMissMs: nonNegative('ttl.attractionMissMs', config.ttl?.attractionMissMs, 24 * HOUR_MS),
			emptyArtistEventsMs: eventContentMs(
				'ttl.emptyArtistEventsMs',
				config.ttl?.emptyArtistEventsMs,
				6 * HOUR_MS,
			),
			venuesMs: nonNegative('ttl.venuesMs', config.ttl?.venuesMs, 6 * HOUR_MS),
		},
		staleIfErrorMs: eventContentMs('staleIfErrorMs', config.staleIfErrorMs, 24 * HOUR_MS),
		coordinateDecimals: coordinateDecimals(config.coordinateDecimals),
		collapseUpsells: config.collapseUpsells ?? true,
		images: config.images ?? 'all',
		getArtistGenres: config.getArtistGenres,
		onQuota: config.onQuota,
		onRateLimit: config.onRateLimit,
		onStale: config.onStale,
	};
}
