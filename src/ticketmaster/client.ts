import { resolveCache, resolveFetch } from '../core/index';
import { createTicketmasterArtistApi } from './artist-match';
import { createTicketmasterAttractionsApi } from './attractions';
import { resolveTicketmasterConfig } from './config';
import type { TicketmasterClientConfig } from './config';
import type { IndexedEvent, RememberedPackages, TicketmasterContext } from './context';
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
	TicketmasterCallOptions,
	TicketmasterEvent,
	TicketmasterEventList,
	TicketmasterEventQuery,
	TicketmasterGeoCircle,
	TicketmasterListOptions,
	TicketmasterNearEventsOptions,
	TicketmasterPage,
	TicketmasterQuotaSnapshot,
	TicketmasterVenue,
	TicketmasterVenueEventsOptions,
	TicketmasterVenueSearchOptions,
} from './model';
import { createTicketmasterKeys } from './params';
import { createTicketmasterStore } from './store';
import { createTicketmasterTransport } from './transport';
import { createTicketmasterVenuesApi } from './venues';

/** Events the session index and the package memo hold at most. */
const SESSION_EVENTS = 2000;

export interface TicketmasterClient {
	// ---- events ---------------------------------------------------------------------------
	/** ONE page of `/events`. With a `keyword` it is kept in instance memory only. */
	searchEvents(
		query: TicketmasterEventQuery,
		options?: TicketmasterCallOptions,
	): Promise<TicketmasterPage<TicketmasterEvent>>;
	/** Reads pages until a short one, `maxItems`, or the deep-paging cap (`truncated`). */
	listEvents(
		query: TicketmasterEventQuery,
		options?: TicketmasterListOptions,
	): Promise<TicketmasterEventList>;
	/** Upcoming events of one or many attractions; the ids are folded into requests of 50.
	 *  When some of those requests fail it throws `TicketmasterIncompleteResultError` carrying
	 *  what loaded; when all fail, the cause itself. `maxItems` applies per request of 50 ids. */
	getEventsByAttraction(
		attractionIds: string | readonly string[],
		options?: TicketmasterAttractionEventsOptions,
	): Promise<TicketmasterEventList>;
	getEventsNear(
		center: TicketmasterGeoCircle,
		options?: TicketmasterNearEventsOptions,
	): Promise<TicketmasterEventList>;
	getEventsByVenue(
		venueId: string,
		options?: TicketmasterVenueEventsOptions,
	): Promise<TicketmasterEventList>;
	/** `null` means GONE (404 / 410) and nothing else; every other failure throws. An event a
	 *  list of this instance delivered within the single-event TTL is answered without a
	 *  request. */
	getEvent(id: string, options?: TicketmasterCallOptions): Promise<TicketmasterEvent | null>;
	/** Upcoming-event tallies per venue, counted from `/events` with the upsell collapse: the
	 *  number `getEventsByVenue` would return, not the venue's `upcomingEventsTotal`. */
	countEventsByVenue(
		venueIds: readonly string[],
		options?: TicketmasterCallOptions,
	): Promise<Record<string, number>>;

	// ---- attractions ----------------------------------------------------------------------
	searchAttractions(
		keyword: string,
		options?: TicketmasterAttractionSearchOptions,
	): Promise<TicketmasterPage<TicketmasterAttraction>>;
	getAttraction(id: string, options?: TicketmasterCallOptions): Promise<TicketmasterAttraction | null>;

	// ---- venues ---------------------------------------------------------------------------
	searchVenues(
		keyword: string,
		options?: TicketmasterVenueSearchOptions,
	): Promise<TicketmasterPage<TicketmasterVenue>>;
	getVenuesNear(
		center: TicketmasterGeoCircle,
		options?: TicketmasterVenueSearchOptions,
	): Promise<TicketmasterPage<TicketmasterVenue>>;
	getVenue(id: string, options?: TicketmasterCallOptions): Promise<TicketmasterVenue | null>;

	// ---- artist matching ------------------------------------------------------------------
	/** Identity first (MusicBrainz id), then guarded name tiers. `null` is "no trustworthy
	 *  match NOW": keep matches, ask again later for misses. Rejects when `getArtistGenres`
	 *  rejects. */
	resolveAttraction(
		artist: TicketmasterArtistRef,
		options?: TicketmasterCallOptions,
	): Promise<TicketmasterAttractionMatch | null>;
	/** `resolveAttraction`, then `getEventsByAttraction`; without a match the guarded keyword
	 *  fallback (ONE page: `truncated` says when the search had more). Rejects when
	 *  `getArtistGenres` rejects during the resolve. `refresh` re-reads the events, not the
	 *  attraction candidates: call `resolveAttraction` with it for those. */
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
	/** Drops the instance's session state (event index, package memo, search memo). The
	 *  injected cache is the caller's to clear. */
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
	const fetch = resolveFetch(config.fetch);
	const limiter = createTicketmasterLimiter(resolved.rateLimit);
	const context: TicketmasterContext = {
		config: resolved,
		transport: createTicketmasterTransport(resolved, fetch, limiter),
		store: createTicketmasterStore(resolveCache(config.cache), resolved.staleIfErrorMs, (event) => {
			// A callback of the caller must never fail a read.
			try {
				resolved.onStale?.(event);
			} catch (error) {
				resolved.logger.warn('ticketmaster: the `onStale` callback threw', {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}),
		keys: createTicketmasterKeys(resolved),
		eventIndex: createLru<IndexedEvent>(SESSION_EVENTS),
		packageMemo: createLru<RememberedPackages>(SESSION_EVENTS),
	};
	const events = createTicketmasterEventsApi(context);
	const attractions = createTicketmasterAttractionsApi(context);
	const venues = createTicketmasterVenuesApi(context);
	const artists = createTicketmasterArtistApi(context, events);

	function reset(): void {
		context.eventIndex.clear();
		context.packageMemo.clear();
		context.store.reset();
	}

	return {
		searchEvents: events.searchEvents,
		listEvents: events.listEvents,
		getEventsByAttraction: events.getEventsByAttraction,
		getEventsNear: events.getEventsNear,
		getEventsByVenue: events.getEventsByVenue,
		getEvent: events.getEvent,
		countEventsByVenue: events.countEventsByVenue,
		searchAttractions: attractions.searchAttractions,
		getAttraction: attractions.getAttraction,
		searchVenues: venues.searchVenues,
		getVenuesNear: venues.getVenuesNear,
		getVenue: venues.getVenue,
		resolveAttraction: artists.resolveAttraction,
		getEventsForArtist: artists.getEventsForArtist,
		getQuota: context.transport.quota,
		quotaBlockedUntil: limiter.quotaBlockedUntil,
		reset,
	};
}
