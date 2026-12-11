import {
	DEFAULT_MEMORY_CACHE_MAX_BYTES,
	createQueueTicket,
	deepFreeze,
	resolveCache,
	resolveFetch,
} from '../core/internal';
import { assertReadOptions } from './arguments';
import { createTicketmasterArtistApi } from './artist-match';
import { notifyCaller } from './callback';
import { createTicketmasterAttractionsApi } from './attractions';
import { TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS, resolveTicketmasterConfig } from './config';
import type { TicketmasterClientConfig } from './config';
import type { IndexedEvent, TicketmasterContext } from './context';
import { TICKETMASTER_PROVIDER } from './errors';
import { createTicketmasterEventsApi } from './events';
import { createTicketmasterLimiter } from './limiter';
import { createLru } from './lru';
import type {
	TicketmasterArtistEvents,
	TicketmasterArtistEventsOptions,
	TicketmasterArtistRef,
	TicketmasterAttraction,
	TicketmasterAttractionEventsOptions,
	TicketmasterAttractionMatch,
	TicketmasterAttractionSearchOptions,
	TicketmasterReadOptions,
	TicketmasterEvent,
	TicketmasterEventList,
	TicketmasterEventQuery,
	TicketmasterGeoCircle,
	TicketmasterListOptions,
	TicketmasterNearEventsOptions,
	TicketmasterPage,
	TicketmasterQuotaSnapshot,
	TicketmasterVenue,
	TicketmasterVenueEventCounts,
	TicketmasterVenueEventsOptions,
	TicketmasterVenueSearchOptions,
} from './model';
import { createTicketmasterKeys } from './params';
import { createTicketmasterStore } from './store';
import { createTicketmasterTransport } from './transport';
import { createTicketmasterVenuesApi } from './venues';

/** Events the session index holds at most. */
const SESSION_EVENTS = 2000;

export interface TicketmasterClient {
	// ---- events ---------------------------------------------------------------------------
	/** ONE page of `/events` (`query.page`, `query.size`). With a `keyword` it is kept in
	 *  instance memory only, never in the cache. */
	searchEvents(
		query: TicketmasterEventQuery,
		options?: TicketmasterReadOptions,
	): Promise<TicketmasterPage<TicketmasterEvent>>;
	/** Reads pages until a short one, `maxItems`, or the deep-paging cap (`truncated`). With
	 *  a `keyword` it is kept in instance memory only, never in the cache. */
	listEvents(
		query: TicketmasterEventQuery,
		options?: TicketmasterListOptions,
	): Promise<TicketmasterEventList>;
	/** Upcoming events of one or many attractions; the ids are folded into requests of 50.
	 *  With more than 50 ids, when some of those requests fail and at least one succeeds, it
	 *  throws `TicketmasterIncompleteResultError` carrying what loaded; when all fail, the
	 *  cause itself. `maxItems` applies per request of 50 ids. */
	getEventsByAttraction(
		attractionIds: string | readonly string[],
		options?: TicketmasterAttractionEventsOptions,
	): Promise<TicketmasterEventList>;
	/** Events around a point, relevance first. Reads pages up to `maxItems` (default 100) or
	 *  the deep-paging cap. */
	getEventsNear(
		center: TicketmasterGeoCircle,
		options?: TicketmasterNearEventsOptions,
	): Promise<TicketmasterEventList>;
	/** Every event of one venue, date order: reads pages until a short one, `maxItems` or the
	 *  deep-paging cap. */
	getEventsByVenue(
		venueId: string,
		options?: TicketmasterVenueEventsOptions,
	): Promise<TicketmasterEventList>;
	/** `null` means GONE (404 / 410) and nothing else; every other failure throws, an ok answer
	 *  whose body is not a JSON object included (`ParseError`). An event a
	 *  list of this instance delivered within the single-event TTL is answered without a
	 *  request. */
	getEvent(id: string, options?: TicketmasterReadOptions): Promise<TicketmasterEvent | null>;
	/** UPCOMING events per venue (start at or after the moment of the request), counted from
	 *  `/events` with the upsell collapse: the number `getEventsByVenue(id, { upcomingOnly:
	 *  true })` would return, not the venue's `upcomingEventsTotal`. Every asked id has an
	 *  entry. `truncated` is true when the deep-paging cap ended the read: the tallies are then
	 *  lower bounds. */
	countEventsByVenue(
		venueIds: readonly string[],
		options?: TicketmasterReadOptions,
	): Promise<TicketmasterVenueEventCounts>;

	// ---- attractions ----------------------------------------------------------------------
	/** ONE page of attractions (`options.page`, `options.size`). Kept in instance memory only,
	 *  never in the cache. */
	searchAttractions(
		keyword: string,
		options?: TicketmasterAttractionSearchOptions,
	): Promise<TicketmasterPage<TicketmasterAttraction>>;
	/** `null` means GONE (404 / 410) and nothing else; a malformed body is a `ParseError`. */
	getAttraction(id: string, options?: TicketmasterReadOptions): Promise<TicketmasterAttraction | null>;

	// ---- venues ---------------------------------------------------------------------------
	/** ONE page of venues (`options.page`, `options.size`). Kept in instance memory only,
	 *  never in the cache. */
	searchVenues(
		keyword: string,
		options?: TicketmasterVenueSearchOptions,
	): Promise<TicketmasterPage<TicketmasterVenue>>;
	/** ONE page of venues around a point. Stored in the cache (`ttl.venuesMs`, kind
	 *  `'venues:near'`); an empty page never answers a failed request. */
	searchVenuesNear(
		center: TicketmasterGeoCircle,
		options?: TicketmasterVenueSearchOptions,
	): Promise<TicketmasterPage<TicketmasterVenue>>;
	/** `null` means GONE (404 / 410) and nothing else; a malformed body is a `ParseError`. */
	getVenue(id: string, options?: TicketmasterReadOptions): Promise<TicketmasterVenue | null>;

	// ---- artist matching ------------------------------------------------------------------
	/** Identity first (MusicBrainz id), then guarded name tiers. `null` is "no trustworthy
	 *  match NOW": keep matches, ask again later for misses. Rejects when `getArtistGenres`
	 *  rejects. */
	resolveAttraction(
		artist: TicketmasterArtistRef,
		options?: TicketmasterReadOptions,
	): Promise<TicketmasterAttractionMatch | null>;
	/** `resolveAttraction`, then `getEventsByAttraction`; without a match the guarded keyword
	 *  fallback (ONE page: `truncated` says when the search had more). `upcomingOnly` (default
	 *  true) and `maxItems` hold on both paths; the fallback returns at most `maxItems` events
	 *  and says `truncated` when it cut. Rejects when `getArtistGenres` rejects during the
	 *  resolve. `refresh` re-reads the events, not the attraction candidates: call
	 *  `resolveAttraction` with it for those. */
	getEventsForArtist(
		artist: TicketmasterArtistRef,
		options?: TicketmasterArtistEventsOptions,
	): Promise<TicketmasterArtistEvents>;

	// ---- quota / state --------------------------------------------------------------------
	/** The last reading of the rate-limit headers in this instance, or `null`. */
	getQuota(): TicketmasterQuotaSnapshot | null;
	/** Epoch ms until which the instance refuses calls after a spent day quota, else 0. The
	 *  block lives in this instance only: a second one finds out with one request. */
	quotaBlockedUntil(): number;
	/** Removes all stored Ticketmaster content this client can reach: its own memory (event
	 *  index with the packages, search memo) and the cache — every entry of the client's own
	 *  default cache, and the `ticketmaster:` entries of an injected one (other modules'
	 *  entries in a shared cache stay; another client on the same cache loses its copies too).
	 *  The limiter and a quota block are kept. Call it while no read is running: a request in
	 *  flight still delivers its answer, and with an injected cache stores it. */
	reset(): void;
}

/**
 * A Discovery API v2 client. Throws `ConfigError` without an `apiKey`: a missing key is a
 * configuration error, not "no events". Every instance has its own limiter, quota state and
 * session memory; share ONE instance per key within a process, or the instances together
 * overrun the key's per-second budget.
 */
export function createTicketmasterClient(config: TicketmasterClientConfig): TicketmasterClient {
	const resolved = resolveTicketmasterConfig(config);
	const fetch = resolveFetch(config.fetch, TICKETMASTER_PROVIDER);
	const limiter = createTicketmasterLimiter({
		...resolved.rateLimit,
		throttle: {
			baseDelayMs: resolved.retry.throttleBaseDelayMs,
			maxDelayMs: resolved.retry.maxDelayMs,
			maxWaitMs: resolved.retry.maxDelayMs,
		},
		throttleStreak: resolved.retry.throttleAttempts,
	});
	const context: TicketmasterContext = {
		config: resolved,
		transport: createTicketmasterTransport(resolved, fetch, limiter),
		// A cache of the client's own drops what can answer nothing any more: past its TTL and
		// older than `ttl.maxStaleMs` (24 h at most), so Event Content is not held in memory past
		// the age it may be shown at.
		store: createTicketmasterStore(
			resolveCache(config.cache, TICKETMASTER_PROVIDER, {
				maxStaleMs: resolved.ttl.maxStaleMs,
				maxBytes: DEFAULT_MEMORY_CACHE_MAX_BYTES,
			}),
			{
				maxStaleMs: resolved.ttl.maxStaleMs,
				staleOnError: resolved.staleOnError,
				now: resolved.now,
				keep: resolved.keep,
				ownsCache: config.cache === undefined || config.cache === false,
				onStale: (event) => {
					notifyCaller(resolved.logger, 'onStale', resolved.onStale, event);
				},
			},
		),
		keys: createTicketmasterKeys(resolved),
		// With `cache: false` nothing is kept, the client's own memory included. An entry past
		// every age it may answer at is dropped, not kept until the bound pushes it out.
		// An entry is dead when no part of it may answer any more.
		eventIndex: createLru<IndexedEvent>(resolved.keep ? SESSION_EVENTS : 0, {
			isDead: ({ fetchedAt, packagesFetchedAt }) => {
				const nowMs = resolved.now();
				const eventDead =
					fetchedAt === undefined ||
					nowMs - fetchedAt > Math.max(resolved.ttl.eventMs, resolved.ttl.maxStaleMs);
				const packagesDead =
					packagesFetchedAt === undefined ||
					nowMs - packagesFetchedAt > TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS;
				return eventDead && packagesDead;
			},
			now: resolved.now,
		}),
	};
	const events = createTicketmasterEventsApi(context);
	const attractions = createTicketmasterAttractionsApi(context);
	const venues = createTicketmasterVenuesApi(context);
	const artists = createTicketmasterArtistApi(context, events);

	function reset(): void {
		context.eventIndex.clear();
		context.store.reset();
	}

	/** A read as the caller sees it: its options checked before anything else (a wrong
	 *  `priority` or `retry` is refused on a cache hit too), a queue ticket of its own when the
	 *  caller gave none (every request of the read keeps the read's place), and its answer
	 *  deep-frozen (core's `deepFreeze` rule): the events in it are shared with the cache, the
	 *  event index and every other caller. */
	function read<A, O extends TicketmasterReadOptions, R>(
		method: (argument: A, options?: O) => Promise<R>,
	): (argument: A, options?: O) => Promise<R> {
		return async (argument, options) => {
			assertReadOptions(options);
			const ticketed = (
				options?.ticket === undefined ? { ...options, ticket: createQueueTicket() } : options
			) as O;
			return deepFreeze(await method(argument, ticketed));
		};
	}

	return {
		searchEvents: read(events.searchEvents),
		listEvents: read(events.listEvents),
		getEventsByAttraction: read(events.getEventsByAttraction),
		getEventsNear: read(events.getEventsNear),
		getEventsByVenue: read(events.getEventsByVenue),
		getEvent: read(events.getEvent),
		countEventsByVenue: read(events.countEventsByVenue),
		searchAttractions: read(attractions.searchAttractions),
		getAttraction: read(attractions.getAttraction),
		searchVenues: read(venues.searchVenues),
		searchVenuesNear: read(venues.searchVenuesNear),
		getVenue: read(venues.getVenue),
		resolveAttraction: read(artists.resolveAttraction),
		getEventsForArtist: read(artists.getEventsForArtist),
		getQuota: context.transport.quota,
		quotaBlockedUntil: limiter.quotaBlockedUntil,
		reset,
	};
}
