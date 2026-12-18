import { chunksOf, deepFreeze, finiteNumberOf } from '../core/internal';
import { TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS } from './config';
import type { IndexedEvent, TicketmasterContext } from './context';
import { compareTicketmasterEventsByStart, undatedLast } from './dates';
import { TICKETMASTER_PROVIDER, TicketmasterIncompleteResultError } from './errors';
import type {
	TicketmasterAttractionEventsOptions,
	TicketmasterCollapseUpsellOptions,
	TicketmasterReadOptions,
	TicketmasterEvent,
	TicketmasterEventList,
	TicketmasterEventQuery,
	TicketmasterGeoCircle,
	TicketmasterListOptions,
	TicketmasterNearEventsOptions,
	TicketmasterPage,
	TicketmasterVenueEventCounts,
	TicketmasterVenueEventsOptions,
} from './model';
import {
	assertPageAllowed,
	collectPages,
	maxItemsOf,
	pageInfo,
	ticketmasterMaxPagesFor,
	totalOf,
} from './paging';
import type { CollectedPages, PageBatch } from './paging';
import { eventParams, idsOf, resourceId } from './params';
import type { EventParams, TicketmasterParams } from './params';
import type { TicketmasterRawCollection, TicketmasterRawEvent } from './raw';
import type { StoreResult } from './store';
import { toTicketmasterEvent, toTicketmasterEvents } from './transform';
import { requestOptionsOf } from './transport';
import { collapseUpsells } from './upsell';

/** Ids per `/events` request. `attractionId` takes a comma-separated list; 50 keep the URL
 *  under about 1 KB. */
const ATTRACTION_IDS_PER_REQUEST = 50;
/** Venue ids per count request: few enough that a busy chunk stays inside the paging cap. */
const VENUE_IDS_PER_COUNT_REQUEST = 15;
/** One page of `searchEvents` when the query names no size, and the default bound of
 *  `getEventsNear`. */
const LIST_PAGE_SIZE = 100;
/** The page of a list read to its end: the API's largest page (`size` up to 200, as this
 *  module states the Discovery API's limit; not checked against a live response), so a drain
 *  takes half the requests (and half the day budget) it would at 100. The deep-paging cap
 *  allows the same 1 000 events either way. */
const DRAIN_PAGE_SIZE = 200;

/** What a list key stores: the transformed events as the API sent them (not collapsed, the
 *  undated ones included), so one entry serves every option set of the caller. */
interface StoredEventList {
	events: readonly TicketmasterEvent[];
	total?: number;
	truncated: boolean;
	/** Clock reading when the last response of the list arrived. Stored WITH the list, so a
	 *  copy read back later still says how old its content is. */
	fetchedAt: number;
}

/** An event of a count, with the ids of EVERY venue it is embedded with. */
interface CountedEvent {
	event: TicketmasterEvent;
	venueIds: string[];
}

/** The records of a count page; images are not needed to count. */
function countedEvents(records: readonly TicketmasterRawEvent[]): CountedEvent[] {
	const counted: CountedEvent[] = [];
	for (const record of records) {
		if (record === null || typeof record !== 'object') continue;
		const venues: unknown = record._embedded?.venues;
		const venueIds = Array.isArray(venues)
			? venues
					.map((venue: unknown) => (venue as { id?: unknown } | null)?.id)
					.filter((id): id is string => typeof id === 'string' && id !== '')
			: [];
		counted.push({ event: toTicketmasterEvent(record, { images: 'none' }), venueIds });
	}
	return counted;
}

/** One `/events` response, mapped. `received` counts the records it was mapped from, at
 *  most the size asked for; `page` is the response's `page` object as it arrived. */
type MappedPage<T> = PageBatch<T> & { received: number; page?: unknown };

/** What a page key stores. */
interface StoredEventPage extends TicketmasterPage<TicketmasterEvent> {
	/** As on `StoredEventList`. */
	fetchedAt: number;
}

/**
 * Where the events of a list answer come from. Everything the client keeps in memory about
 * them is stamped with `fetchedAt`, the time the content left the API, and never with the time
 * of the read: a copy read from a cache at hour 23 is 23 hours old, not new.
 */
export interface EventOrigin {
	/** Clock reading when the response that carried the event arrived; `undefined` when the
	 *  stored copy does not say (such an event is kept nowhere). */
	fetchedAt(this: void, id: string): number | undefined;
	/** The event came with a request THIS call made or joined, not from a stored copy. Only
	 *  such an event enters the event index. */
	fromNetwork(this: void, id: string): boolean;
}

/** The origin of an answer whose events all came with one response. */
export function eventOriginOf(result: StoreResult<{ fetchedAt?: unknown }>): EventOrigin {
	const { fetchedAt } = result.value;
	const at = finiteNumberOf(fetchedAt);
	return { fetchedAt: () => at, fromNetwork: () => result.fromNetwork };
}

/** The events of several stored lists merged into one, with where each came from. */
interface MergedChunks {
	loaded: TicketmasterEvent[];
	origin: EventOrigin;
	truncated: boolean;
}

/** Merges the lists of the chunks of one id list. An event of several attractions is in
 *  several chunks; one copy is kept, the one that arrived from the network when there is one.
 *  Per event, not per call: a chunk read from the cache says nothing new about its events and
 *  must not enter the index because ANOTHER chunk came from the network. */
function mergeChunks(results: readonly StoreResult<StoredEventList>[]): MergedChunks {
	const loaded: TicketmasterEvent[] = [];
	/** Where each event id sits in `loaded`. */
	const position = new Map<string, number>();
	const arrived = new Set<string>();
	/** When the kept copy of each event was fetched, the ones from a stored chunk included. */
	const fetchedAts = new Map<string, number>();
	let truncated = false;
	for (const result of results) {
		const origin = eventOriginOf(result);
		truncated ||= result.value.truncated;
		for (const event of result.value.events) {
			if (event.id === '') {
				loaded.push(event);
				continue;
			}
			const at = position.get(event.id);
			const fetchedAt = origin.fetchedAt(event.id);
			if (at === undefined) {
				position.set(event.id, loaded.length);
				loaded.push(event);
				if (result.fromNetwork) arrived.add(event.id);
				if (fetchedAt !== undefined) fetchedAts.set(event.id, fetchedAt);
			} else if (result.fromNetwork && !arrived.has(event.id)) {
				loaded[at] = event;
				arrived.add(event.id);
				if (fetchedAt === undefined) fetchedAts.delete(event.id);
				else fetchedAts.set(event.id, fetchedAt);
			}
		}
	}
	return {
		loaded,
		origin: { fetchedAt: (id) => fetchedAts.get(id), fromNetwork: (id) => arrived.has(id) },
		truncated,
	};
}

/** The ids of a venue tally as an object of counts. Defined, not assigned: a venue id is
 *  provider text, and `constructor` or `__proto__` must be an id like any other. */
function countsRecord(tally: ReadonlyMap<string, number>): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const [id, count] of tally) {
		Object.defineProperty(counts, id, {
			value: count,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return counts;
}

export function createTicketmasterEventsApi(context: TicketmasterContext) {
	const { config, transport, store, keys, eventIndex } = context;
	const { now } = config;

	function paramsOf(query: TicketmasterEventQuery, size = LIST_PAGE_SIZE): EventParams {
		return eventParams(query, {
			locale: config.locale,
			segmentId: config.segmentId,
			coordinateDecimals: config.coordinateDecimals,
			now: now(),
			size,
		});
	}

	/** The client's collapse, or a read's own: `true` folds with the default patterns. */
	function collapse(
		events: readonly TicketmasterEvent[],
		setting: boolean | TicketmasterCollapseUpsellOptions = config.collapseUpsells,
	): TicketmasterEvent[] {
		if (setting === false) return [...events];
		return collapseUpsells(events, setting === true ? undefined : setting);
	}

	/** ONE `/events` page as the API sent it, with each record mapped by `map`. */
	async function fetchPageOf<T>(
		params: TicketmasterParams,
		request: TicketmasterReadOptions | undefined,
		map: (records: readonly TicketmasterRawEvent[]) => T[],
	): Promise<MappedPage<T>> {
		const data = (await transport.get('/events.json', params, requestOptionsOf(request))) as
			TicketmasterRawCollection<'events', TicketmasterRawEvent> | null | undefined;
		// A collection without `_embedded` is an empty page, not an error.
		const sent = Array.isArray(data?._embedded?.events) ? data._embedded.events : [];
		// No more than was asked for: the upsell collapse compares the events of a day and city
		// with each other, so an answer far over its size would hold up the event loop. Cut before
		// it is counted, so a list without the rest is not taken for complete.
		const raw = sent.slice(0, Number(params.size ?? sent.length));
		const total = totalOf(data?.page);
		return {
			items: map(raw),
			received: raw.length,
			...(data?.page === undefined ? {} : { page: data.page }),
			...(total === undefined ? {} : { total }),
		};
	}

	/** The transformed events of ONE `/events` page. */
	function fetchEventPage(
		params: TicketmasterParams,
		request?: TicketmasterReadOptions,
	): Promise<MappedPage<TicketmasterEvent>> {
		return fetchPageOf(params, request, (raw) => toTicketmasterEvents(raw, { images: config.images }));
	}

	/** When the content of `event` was fetched: the OLDEST of the responses it was built from.
	 *  The collapse folds sibling listings into `packages`, and in a list merged from several
	 *  requests a sibling can come from an older response than the event itself. `undefined`
	 *  when one of them is unknown. */
	function contentFetchedAt(event: TicketmasterEvent, origin: EventOrigin): number | undefined {
		let oldest = origin.fetchedAt(event.id);
		for (const listing of event.packages ?? []) {
			const at = origin.fetchedAt(listing.id);
			if (oldest === undefined || at === undefined) return undefined;
			oldest = Math.min(oldest, at);
		}
		return oldest;
	}

	/** Sets one part of an index entry, keeping the other: `part` is replaced only by content
	 *  fetched later than the content it holds. */
	function remember(
		id: string,
		entry: IndexedEvent,
		heldAt: (held: IndexedEvent) => number | undefined,
		at: number,
	): void {
		const held = eventIndex.get(id);
		const previous = held === undefined ? undefined : heldAt(held);
		if (previous !== undefined && previous > at) return;
		eventIndex.set(id, { ...held, ...entry });
	}

	/** Keeps the packages of a list answer under the time they were FETCHED. A read from a
	 *  stored copy brings that time along, so it can add packages but never make them younger. */
	function rememberPackages(events: readonly TicketmasterEvent[], origin: EventOrigin): void {
		for (const event of events) {
			if (event.packages === undefined || event.id === '') continue;
			const fetchedAt = contentFetchedAt(event, origin);
			if (fetchedAt === undefined) continue;
			remember(
				event.id,
				{ packages: event.packages, packagesFetchedAt: fetchedAt },
				(held) => held.packagesFetchedAt,
				fetchedAt,
			);
		}
	}

	/** `event` with the packages a list answer brought, while they are younger than 24 h. */
	function withPackages(event: TicketmasterEvent): TicketmasterEvent {
		if (event.packages !== undefined) return event;
		const held = eventIndex.get(event.id);
		if (
			held?.packages === undefined ||
			held.packagesFetchedAt === undefined ||
			now() - held.packagesFetchedAt > TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS
		) {
			return event;
		}
		return { ...event, packages: held.packages };
	}

	/** Puts an event into the index unless the index holds a copy fetched LATER. */
	function indexEvent(event: TicketmasterEvent, fetchedAt: number): void {
		if (event.id === '') return;
		remember(event.id, { event, fetchedAt }, (held) => held.fetchedAt, fetchedAt);
	}

	function indexEvents(events: readonly TicketmasterEvent[], origin: EventOrigin): void {
		for (const event of events) {
			if (!origin.fromNetwork(event.id)) continue;
			// The age of an entry is the age of its oldest part, the folded packages included.
			const fetchedAt = contentFetchedAt(event, origin);
			if (fetchedAt !== undefined) indexEvent(event, fetchedAt);
		}
	}

	/** The steps every list answer goes through: undated filter, upsell collapse, undated
	 *  last, packages and (for what arrived from the network) the event into the index. */
	function finishEvents(
		stored: readonly TicketmasterEvent[],
		options: TicketmasterListOptions | undefined,
		origin: EventOrigin,
	): TicketmasterEvent[] {
		const dated =
			options?.includeUndated === false
				? stored.filter((event) => !event.start.dateUndetermined)
				: stored;
		const events = undatedLast(collapse(dated, options?.collapseUpsells));
		rememberPackages(events, origin);
		// Indexed AFTER the collapse, so a detail read by the standard id gets the object that
		// carries `packages`.
		indexEvents(events, origin);
		return events;
	}

	/** The page walk of a list read, for any page reader: up to `maxItems` or the deep-paging
	 *  cap. */
	function drainPages<T>(
		built: EventParams,
		maxItems: number | undefined,
		fetchPage: (params: TicketmasterParams) => Promise<PageBatch<T>>,
		dedupeKey: (item: T) => string | undefined,
	): Promise<CollectedPages<T>> {
		const { params, size } = built;
		const wanted = maxItems === undefined ? Number.POSITIVE_INFINITY : Math.ceil(maxItems / size);
		return collectPages((page) => fetchPage(page === 0 ? params : { ...params, page: String(page) }), {
			pageSize: size,
			maxPages: Math.min(ticketmasterMaxPagesFor(size), wanted),
			dedupeKey,
		});
	}

	/** One drained query through the store. A keyword query stays in the instance memo: search
	 *  terms are high-cardinality and would only churn a persistent cache. */
	function loadList(
		query: TicketmasterEventQuery,
		options: TicketmasterListOptions | undefined,
	): Promise<StoreResult<StoredEventList>> {
		const maxItems = maxItemsOf(options?.maxItems);
		const built = paramsOf(query, Math.min(maxItems ?? DRAIN_PAGE_SIZE, DRAIN_PAGE_SIZE));
		const keyParams =
			maxItems === undefined ? built.keyParams : { ...built.keyParams, '~maxItems': String(maxItems) };
		const key = keys.imageKey('events:list', keyParams);
		async function fetcher(): Promise<StoredEventList> {
			const collected = await drainPages(
				built,
				maxItems,
				(params) => fetchEventPage(params, options),
				(event) => (event.id === '' ? undefined : event.id),
			);
			return {
				events: collected.items,
				truncated: collected.truncated,
				...(collected.total === undefined ? {} : { total: collected.total }),
				fetchedAt: now(),
			};
		}
		if (built.params.keyword !== undefined) {
			return store.memoized(key, config.ttl.searchMs, fetcher, options?.refresh);
		}
		// An empty list past its TTL is no answer to a failed request: "no events" would be a
		// guess. The same holds for every empty answer below.
		return store.cached(key, config.ttl.eventsMs, fetcher, {
			kind: 'events:list',
			refresh: options?.refresh,
			isMiss: (list) => list.events.length === 0,
		});
	}

	async function listEvents(
		query: TicketmasterEventQuery,
		options?: TicketmasterListOptions,
	): Promise<TicketmasterEventList> {
		const result = await loadList(query, options);
		const { value } = result;
		const events = finishEvents(value.events, options, eventOriginOf(result));
		// The server's date order places a date-only event by its own reading of the day; the
		// order promised here is `compareTicketmasterEventsByStart`'s. Any other sort stays the server's.
		if (query.sort === 'date,asc') events.sort(compareTicketmasterEventsByStart);
		return {
			events,
			...(value.total === undefined ? {} : { total: value.total }),
			truncated: value.truncated,
		};
	}

	async function searchEvents(
		query: TicketmasterEventQuery,
		options?: TicketmasterReadOptions,
	): Promise<TicketmasterPage<TicketmasterEvent>> {
		const built = paramsOf(query);
		const number = query.page ?? 0;
		// Refused here: the API answers a page past the cap with a 400 that is still counted.
		assertPageAllowed(built.size, number);
		const params = number === 0 ? built.params : { ...built.params, page: String(number) };
		const key = keys.imageKey('events:page', { ...built.keyParams, page: String(number) });
		async function fetcher(): Promise<StoredEventPage> {
			const batch = await fetchEventPage(params, options);
			return {
				fetchedAt: now(),
				items: batch.items,
				page: pageInfo(batch.page, built.size, number, batch.items.length),
			};
		}
		const result =
			built.params.keyword !== undefined
				? await store.memoized(key, config.ttl.searchMs, fetcher, options?.refresh)
				: await store.cached(key, config.ttl.eventsMs, fetcher, {
						kind: 'events:page',
						refresh: options?.refresh,
						isMiss: (page) => page.items.length === 0,
					});
		const { value } = result;
		const origin = eventOriginOf(result);
		// A page keeps the API's order: the undated events are not moved.
		const items = collapse(value.items);
		rememberPackages(items, origin);
		indexEvents(items, origin);
		return { items, page: value.page };
	}

	/** Reads each chunk of an id list in turn. Each is a cache entry of its own, so a failed
	 *  one is simply absent (never stored as empty) and is asked again by the next call. */
	async function loadChunks(
		chunks: readonly (readonly string[])[],
		options: TicketmasterAttractionEventsOptions | undefined,
	): Promise<{ loaded: StoreResult<StoredEventList>[]; failed: number; lastError: unknown }> {
		const loaded: StoreResult<StoredEventList>[] = [];
		let failed = 0;
		let lastError: unknown;
		for (const attractionId of chunks) {
			try {
				loaded.push(
					await loadList(
						{
							attractionId,
							sort: 'date,asc',
							upcomingOnly: options?.upcomingOnly !== false,
							near: options?.near,
							countryCode: options?.countryCode,
						},
						options,
					),
				);
			} catch (error) {
				failed++;
				lastError = error;
			}
		}
		return { loaded, failed, lastError };
	}

	async function getEventsByAttraction(
		attractionIds: string | readonly string[],
		options?: TicketmasterAttractionEventsOptions,
	): Promise<TicketmasterEventList> {
		const ids = idsOf(
			typeof attractionIds === 'string' ? [attractionIds] : attractionIds,
			'attractionIds',
		);
		if (ids.length === 0) return { events: [], truncated: false };

		const chunks = chunksOf(ids, ATTRACTION_IDS_PER_REQUEST);
		const { loaded, failed, lastError } = await loadChunks(chunks, options);
		// Nothing loaded at all: the cause itself (quota, a bad key, no connection) says more
		// than "incomplete".
		if (failed === chunks.length) throw lastError;

		const merged = mergeChunks(loaded);
		const events = finishEvents(merged.loaded, options, merged.origin).sort(
			compareTicketmasterEventsByStart,
		);
		// A shorter list returned silently would read as "these artists have no events".
		if (failed > 0) {
			throw new TicketmasterIncompleteResultError(
				`ticketmaster: ${String(failed)} of ${String(chunks.length)} requests of this list failed`,
				{ partial: deepFreeze(events), failed, total: chunks.length, cause: lastError },
			);
		}
		// The total of ONE request only: across requests the totals overlap (an event of two
		// attractions in two requests is counted in both), and their sum is no count of `events`.
		const total = chunks.length === 1 ? loaded[0]?.value.total : undefined;
		return { events, ...(total === undefined ? {} : { total }), truncated: merged.truncated };
	}

	function getEventsNear(
		center: TicketmasterGeoCircle,
		options?: TicketmasterNearEventsOptions,
	): Promise<TicketmasterEventList> {
		return listEvents(
			{
				near: center,
				sort: options?.sort ?? 'relevance,desc',
				upcomingOnly: options?.upcomingOnly === true,
			},
			{ ...options, maxItems: options?.maxItems ?? LIST_PAGE_SIZE },
		);
	}

	function getEventsByVenue(
		venueId: string,
		options?: TicketmasterVenueEventsOptions,
	): Promise<TicketmasterEventList> {
		return listEvents(
			{ venueId, sort: options?.sort ?? 'date,asc', upcomingOnly: options?.upcomingOnly === true },
			options,
		);
	}

	/** One event through the store. `null` is GONE (404 / 410) and nothing else: a caller marks
	 *  a saved event as delisted on it, so no other failure may arrive here as `null` (the
	 *  transport throws `ParseError` for an ok answer without a JSON object). A stored copy older
	 *  than the event indexed at `indexedAt` does not answer a failure: the detail would go back
	 *  to a status the list has already replaced. */
	async function fetchEvent(
		id: string,
		key: string,
		refresh: boolean,
		options: TicketmasterReadOptions | undefined,
		indexedAt: number | undefined,
	): Promise<TicketmasterEvent | null> {
		const result = await store.cached<TicketmasterEvent | null>(
			key,
			config.ttl.eventMs,
			async () => {
				const data = (await transport.get(
					`/events/${encodeURIComponent(id)}.json`,
					{ locale: config.locale },
					{ ...requestOptionsOf(options), goneIsNull: true },
				)) as TicketmasterRawEvent | null;
				if (data === null) return null;
				const fetched = toTicketmasterEvent(data, { images: config.images });
				indexEvent(fetched, now());
				return fetched;
			},
			{
				kind: 'event',
				refresh,
				// Both ages at the moment of the failure. Taken when the read starts, the age of the
				// index is short by the time the request took, and a copy stored together with the
				// index entry would be refused as older.
				refuses: (_error, ageMs) => indexedAt !== undefined && ageMs > now() - indexedAt,
			},
		);
		if (result.value === null && result.fromNetwork) eventIndex.delete(id);
		return result.value;
	}

	async function getEvent(
		eventId: string,
		options?: TicketmasterReadOptions,
	): Promise<TicketmasterEvent | null> {
		const id = resourceId(eventId);
		const refresh = options?.refresh === true;
		const held = eventIndex.get(id);
		const indexed = held?.event;
		const indexedAt = held?.fetchedAt;
		// The index answers like a stored copy does: only inside the single-event TTL
		// (`ttl.eventMs`; an event carries its status), and never a read that asks for the
		// network.
		if (
			!refresh &&
			indexed !== undefined &&
			indexedAt !== undefined &&
			now() - indexedAt < config.ttl.eventMs
		) {
			return withPackages(indexed);
		}
		const key = keys.imageKey('event', { id, locale: config.locale });
		let event: TicketmasterEvent | null;
		try {
			event = await fetchEvent(id, key, refresh, options, indexedAt);
		} catch (error) {
			// A stored copy as young as the index had its turn inside the store; the index is what
			// is left, under the store's own rules for answering a failure (age bound, no auth failure,
			// the client's `staleOnError`).
			const ageMs = indexedAt === undefined ? 0 : now() - indexedAt;
			if (indexed === undefined || !store.mayAnswerFailure(error, ageMs, refresh)) throw error;
			store.reportStale({ provider: TICKETMASTER_PROVIDER, kind: 'event', key, ageMs, error });
			return withPackages(indexed);
		}
		return event === null ? null : withPackages(event);
	}

	/** The tallies of one group of venues, collapsed per venue with the client's setting, so
	 *  the number next to a venue equals the length of `getEventsByVenue` for it. The query
	 *  matches an event at ANY of its venues, so the event is credited to every asked venue it
	 *  names, not to its first one only. Returns whether the cap cut the group. */
	async function countGroup(
		venueId: readonly string[],
		tally: Map<string, number>,
		options: TicketmasterReadOptions | undefined,
	): Promise<boolean> {
		const drained = await drainPages(
			paramsOf({ sort: 'date,asc', upcomingOnly: true, venueId }, DRAIN_PAGE_SIZE),
			undefined,
			(params) => fetchPageOf(params, options, countedEvents),
			({ event }) => (event.id === '' ? undefined : event.id),
		);
		const byVenue = new Map<string, TicketmasterEvent[]>();
		for (const { event, venueIds } of drained.items) {
			for (const id of venueIds) {
				if (!tally.has(id)) continue;
				const group = byVenue.get(id);
				if (group) group.push(event);
				else byVenue.set(id, [event]);
			}
		}
		for (const [id, group] of byVenue) tally.set(id, collapse(group).length);
		return drained.truncated;
	}

	async function countEventsByVenue(
		venueIds: readonly string[],
		options?: TicketmasterReadOptions,
	): Promise<TicketmasterVenueEventCounts> {
		const ids = idsOf(venueIds, 'venueIds');
		if (ids.length === 0) return { counts: {}, truncated: false };
		// Upcoming events only: without the date filter the page budget is spent on a venue's
		// past, and the cap is reached before the first event that is still to come. The tally
		// is collapsed before it is stored, so the collapse setting is part of the key.
		const key = keys.collapseKey('venue-counts', {
			...paramsOf({ sort: 'date,asc', upcomingOnly: true }, DRAIN_PAGE_SIZE).keyParams,
			venueId: ids.join(','),
		});
		const { value } = await store.cached<TicketmasterVenueEventCounts>(
			key,
			config.ttl.eventsMs,
			async () => {
				// A Map, not an object: a venue id is provider text (see `countsRecord`).
				const tally = new Map<string, number>(ids.map((id) => [id, 0]));
				let truncated = false;
				for (const group of chunksOf(ids, VENUE_IDS_PER_COUNT_REQUEST)) {
					// The cap cut this group: its tallies are lower bounds, and the answer says so.
					if (await countGroup(group, tally, options)) truncated = true;
				}
				return { counts: countsRecord(tally), truncated };
			},
			{
				kind: 'venue-counts',
				refresh: options?.refresh,
				isMiss: (tally) => Object.values(tally.counts).every((count) => count === 0),
			},
		);
		return value;
	}

	return {
		searchEvents,
		listEvents,
		getEventsByAttraction,
		getEventsNear,
		getEventsByVenue,
		getEvent,
		countEventsByVenue,
		fetchEventPage,
		finishEvents,
	};
}

export type TicketmasterEventsApi = ReturnType<typeof createTicketmasterEventsApi>;
