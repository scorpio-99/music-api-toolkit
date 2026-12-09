import { TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS } from './config';
import type { TicketmasterContext } from './context';
import { compareEventsByStart, undatedLast } from './dates';
import { TicketmasterIncompleteResultError } from './errors';
import type {
	TicketmasterAttractionEventsOptions,
	TicketmasterCallOptions,
	TicketmasterEvent,
	TicketmasterEventList,
	TicketmasterEventQuery,
	TicketmasterGeoCircle,
	TicketmasterListOptions,
	TicketmasterNearEventsOptions,
	TicketmasterPage,
	TicketmasterRequestPriority,
	TicketmasterVenueEventsOptions,
} from './model';
import { assertPageAllowed, clampPageSize, collectPages, maxPagesFor } from './paging';
import type { PageBatch } from './paging';
import { chunk, eventParams, uniqueSorted } from './params';
import type { EventParams, TicketmasterParams } from './params';
import type { TicketmasterRawCollection, TicketmasterRawEvent, TicketmasterRawPage } from './raw';
import type { StoreResult } from './store';
import { toTicketmasterEvent, toTicketmasterEvents } from './transform';
import { collapseUpsells } from './upsell';

/** Ids per `/events` request. `attractionId` takes a comma-separated list; 50 keep the URL
 *  under about 1 KB. */
const ATTRACTION_IDS_PER_REQUEST = 50;
/** Venue ids per count request: few enough that a busy chunk stays inside the paging cap. */
const VENUE_IDS_PER_COUNT_REQUEST = 15;
const LIST_PAGE_SIZE = 100;

/** What a list key stores: the transformed events as the API sent them (not collapsed, the
 *  undated ones included), so one entry serves every option set of the caller. */
interface StoredEventList {
	events: TicketmasterEvent[];
	total?: number;
	truncated: boolean;
}

/** When the events of a list answer arrived from the network: one clock reading for all of
 *  them, a reading per event id (a list merged from several requests), or `undefined` for an
 *  answer read from a stored copy. Only an event with a reading enters the event index. */
export type EventArrival = number | ReadonlyMap<string, number> | undefined;

export function createTicketmasterEventsApi(context: TicketmasterContext) {
	const { config, transport, store, keys, eventIndex, packageMemo } = context;

	function paramsOf(query: TicketmasterEventQuery, size = LIST_PAGE_SIZE): EventParams {
		return eventParams(query, {
			locale: config.locale,
			segmentId: config.segmentId,
			coordinateDecimals: config.coordinateDecimals,
			now: Date.now(),
			size,
		});
	}

	/** The transformed events of ONE `/events` page. */
	async function fetchEventPage(
		params: TicketmasterParams,
		priority?: TicketmasterRequestPriority,
	): Promise<PageBatch<TicketmasterEvent> & { page?: TicketmasterRawPage }> {
		const data = (await transport.get('/events.json', params, { priority })) as
			TicketmasterRawCollection<'events', TicketmasterRawEvent> | null | undefined;
		// A collection without `_embedded` is an empty page, not an error.
		const raw = Array.isArray(data?._embedded?.events) ? data._embedded.events : [];
		const batch: PageBatch<TicketmasterEvent> & { page?: TicketmasterRawPage } = {
			items: toTicketmasterEvents(raw, { images: config.images }),
		};
		const page = data?.page;
		if (page !== undefined && page !== null && typeof page === 'object') {
			batch.page = page;
			if (Number.isFinite(page.totalElements)) batch.total = page.totalElements;
		}
		return batch;
	}

	function rememberPackages(events: readonly TicketmasterEvent[]): void {
		const fetchedAt = Date.now();
		for (const event of events) {
			if (event.packages !== undefined && event.id !== '') {
				packageMemo.set(event.id, { packages: event.packages, fetchedAt });
			}
		}
	}

	function withPackages(event: TicketmasterEvent): TicketmasterEvent {
		if (event.packages !== undefined) return event;
		const remembered = packageMemo.get(event.id);
		if (
			remembered === undefined ||
			Date.now() - remembered.fetchedAt > TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS
		) {
			return event;
		}
		return { ...event, packages: remembered.packages };
	}

	/** Puts an event into the index unless the index holds a copy fetched LATER. */
	function indexEvent(event: TicketmasterEvent, fetchedAt: number): void {
		if (event.id === '') return;
		const held = eventIndex.get(event.id);
		if (held !== undefined && held.fetchedAt > fetchedAt) return;
		eventIndex.set(event.id, { event, fetchedAt });
	}

	function indexEvents(events: readonly TicketmasterEvent[], arrival: EventArrival): void {
		if (arrival === undefined) return;
		for (const event of events) {
			const fetchedAt = typeof arrival === 'number' ? arrival : arrival.get(event.id);
			if (fetchedAt !== undefined) indexEvent(event, fetchedAt);
		}
	}

	/** The steps every list answer goes through: undated filter, upsell collapse, undated
	 *  last, package memo, and (for what arrived from the network) the event index. */
	function finishEvents(
		stored: readonly TicketmasterEvent[],
		options: TicketmasterListOptions | undefined,
		arrival: EventArrival,
	): TicketmasterEvent[] {
		let events =
			options?.includeUndated === false
				? stored.filter((event) => !event.start.dateUndetermined)
				: [...stored];
		const collapse = options?.collapseUpsells ?? config.collapseUpsells;
		if (collapse !== false) events = collapseUpsells(events, collapse === true ? undefined : collapse);
		events = undatedLast(events);
		rememberPackages(events);
		// Indexed AFTER the collapse, so a detail read by the standard id gets the object that
		// carries `packages`.
		indexEvents(events, arrival);
		return events;
	}

	/** Reads the pages of one query, up to `maxItems` or the deep-paging cap. */
	async function drain(
		built: EventParams,
		maxItems: number | undefined,
		priority: TicketmasterRequestPriority | undefined,
	): Promise<StoredEventList> {
		const { params, size } = built;
		const wanted =
			maxItems === undefined ? Number.POSITIVE_INFINITY : Math.ceil(Math.max(1, maxItems) / size);
		const collected = await collectPages(
			(page) => fetchEventPage(page === 0 ? params : { ...params, page: String(page) }, priority),
			{
				pageSize: size,
				maxPages: Math.min(maxPagesFor(size), wanted),
				dedupeKey: (event) => (event.id === '' ? undefined : event.id),
			},
		);
		const list: StoredEventList = { events: collected.items, truncated: collected.truncated };
		if (collected.total !== undefined) list.total = collected.total;
		return list;
	}

	/** One drained query through the store. A keyword query stays in the instance memo: search
	 *  terms are high-cardinality and would only churn a persistent cache. */
	function loadList(
		query: TicketmasterEventQuery,
		options: TicketmasterListOptions | undefined,
	): Promise<StoreResult<StoredEventList>> {
		const maxItems = options?.maxItems;
		const size = clampPageSize(query.size, Math.min(maxItems ?? LIST_PAGE_SIZE, LIST_PAGE_SIZE));
		const built = paramsOf(query, size);
		const keyParams =
			maxItems === undefined ? built.keyParams : { ...built.keyParams, maxItems: String(maxItems) };
		const key = keys.imageKey('events:list', keyParams);
		function fetcher(): Promise<StoredEventList> {
			return drain(built, maxItems, options?.priority);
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
		const { value, fromNetwork } = await loadList(query, options);
		const events = finishEvents(value.events, options, fromNetwork ? Date.now() : undefined);
		// The server's date order places a date-only event by its own reading of the day; the
		// order promised here is `compareEventsByStart`'s. Any other sort stays the server's.
		if (query.sort === 'date,asc') events.sort(compareEventsByStart);
		const list: TicketmasterEventList = { events, truncated: value.truncated };
		if (value.total !== undefined) list.total = value.total;
		return list;
	}

	async function searchEvents(
		query: TicketmasterEventQuery,
		options?: TicketmasterCallOptions,
	): Promise<TicketmasterPage<TicketmasterEvent>> {
		const built = paramsOf(query);
		const number = query.page ?? 0;
		// Refused here: the API answers a page past the cap with a 400 that is still counted.
		assertPageAllowed(built.size, number);
		const params = number === 0 ? built.params : { ...built.params, page: String(number) };
		const key = keys.imageKey('events:page', { ...built.keyParams, page: String(number) });
		async function fetcher(): Promise<TicketmasterPage<TicketmasterEvent>> {
			const batch = await fetchEventPage(params, options?.priority);
			return {
				items: batch.items,
				page: {
					size: batch.page?.size ?? built.size,
					number: batch.page?.number ?? number,
					totalElements: batch.page?.totalElements ?? batch.items.length,
					totalPages: batch.page?.totalPages ?? (batch.items.length > 0 ? number + 1 : 0),
				},
			};
		}
		const { value, fromNetwork } =
			built.params.keyword !== undefined
				? await store.memoized(key, config.ttl.searchMs, fetcher, options?.refresh)
				: await store.cached(key, config.ttl.eventsMs, fetcher, {
						kind: 'events:page',
						refresh: options?.refresh,
						isMiss: (page) => page.items.length === 0,
					});
		// A page keeps the API's order: the undated events are not moved.
		const collapse = config.collapseUpsells;
		const items =
			collapse === false
				? [...value.items]
				: collapseUpsells(value.items, collapse === true ? undefined : collapse);
		rememberPackages(items);
		indexEvents(items, fromNetwork ? Date.now() : undefined);
		return { items, page: value.page };
	}

	async function getEventsByAttraction(
		attractionIds: string | readonly string[],
		options?: TicketmasterAttractionEventsOptions,
	): Promise<TicketmasterEventList> {
		const ids = uniqueSorted(typeof attractionIds === 'string' ? [attractionIds] : attractionIds);
		if (ids.length === 0) return { events: [], truncated: false };

		const chunks = chunk(ids, ATTRACTION_IDS_PER_REQUEST);
		const loaded: TicketmasterEvent[] = [];
		/** Where each event id sits in `loaded`. */
		const position = new Map<string, number>();
		// Per event, not per call: a chunk read from the cache says nothing new about its events
		// and must not enter the index because ANOTHER chunk came from the network.
		const arrivals = new Map<string, number>();
		let truncated = false;
		let total: number | undefined = 0;
		let failed = 0;
		let lastError: unknown;

		// One chunk after the other: each is a cache entry of its own, so a failed one is simply
		// absent (never stored as empty) and is asked again by the next call.
		for (const attractionId of chunks) {
			try {
				const result = await loadList(
					{
						attractionId,
						sort: 'date,asc',
						size: LIST_PAGE_SIZE,
						upcomingOnly: options?.upcomingOnly !== false,
						near: options?.near,
						countryCode: options?.countryCode,
					},
					options,
				);
				const arrivedAt = result.fromNetwork ? Date.now() : undefined;
				truncated ||= result.value.truncated;
				total =
					total === undefined || result.value.total === undefined
						? undefined
						: total + result.value.total;
				for (const event of result.value.events) {
					if (event.id !== '') {
						// An event of several attractions is in several chunks. One copy is kept: the
						// one that arrived from the network, when there is one.
						const at = position.get(event.id);
						if (at !== undefined) {
							if (arrivedAt !== undefined && !arrivals.has(event.id)) {
								loaded[at] = event;
								arrivals.set(event.id, arrivedAt);
							}
							continue;
						}
						position.set(event.id, loaded.length);
						if (arrivedAt !== undefined) arrivals.set(event.id, arrivedAt);
					}
					loaded.push(event);
				}
			} catch (error) {
				failed++;
				lastError = error;
			}
		}

		// Nothing loaded at all: the cause itself (quota, a bad key, no connection) says more
		// than "incomplete".
		if (failed === chunks.length) throw lastError;

		const events = finishEvents(loaded, options, arrivals).sort(compareEventsByStart);
		// A shorter list returned silently would read as "these artists have no events".
		if (failed > 0) {
			throw new TicketmasterIncompleteResultError(
				`ticketmaster: ${String(failed)} of ${String(chunks.length)} requests of this list failed`,
				{ partial: events, failed, total: chunks.length, cause: lastError },
			);
		}
		const list: TicketmasterEventList = { events, truncated };
		if (total !== undefined) list.total = total;
		return list;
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

	async function getEvent(
		id: string,
		options?: TicketmasterCallOptions,
	): Promise<TicketmasterEvent | null> {
		const refresh = options?.refresh === true;
		const indexed = eventIndex.get(id);
		// The index answers like a stored copy does: only inside the single-event TTL (an event
		// carries its status), and never a read that asks for the network.
		if (!refresh && indexed !== undefined && Date.now() - indexed.fetchedAt < config.ttl.eventMs) {
			return withPackages(indexed.event);
		}

		const key = keys.imageKey('event', { id, locale: config.locale });
		let event: TicketmasterEvent | null;
		try {
			const result = await store.cached<TicketmasterEvent | null>(
				key,
				config.ttl.eventMs,
				async () => {
					const data = (await transport.get(
						`/events/${encodeURIComponent(id)}.json`,
						{ locale: config.locale },
						{ priority: options?.priority, goneIsNull: true },
					)) as TicketmasterRawEvent | null;
					// `null` is GONE (404 / 410) and nothing else: a caller marks a saved event as
					// delisted on it, so no other failure may arrive here as `null`.
					if (data === null || typeof data !== 'object') return null;
					const fetched = toTicketmasterEvent(data, { images: config.images });
					indexEvent(fetched, Date.now());
					return fetched;
				},
				{ kind: 'event', refresh },
			);
			event = result.value;
			if (event === null && result.fromNetwork) eventIndex.delete(id);
		} catch (error) {
			// The stored copy had its turn inside the store; the list-fed index is what is left,
			// under the store's own rules for answering a failure (age bound, no auth failure,
			// no refresh).
			const ageMs = indexed === undefined ? 0 : Date.now() - indexed.fetchedAt;
			if (!refresh && indexed !== undefined && store.mayAnswerFailure(error, ageMs)) {
				store.reportStale({ kind: 'event', error, ageMs });
				return withPackages(indexed.event);
			}
			throw error;
		}
		return event === null ? null : withPackages(event);
	}

	async function countEventsByVenue(
		venueIds: readonly string[],
		options?: TicketmasterCallOptions,
	): Promise<Record<string, number>> {
		const ids = uniqueSorted(venueIds);
		if (ids.length === 0) return {};
		const base = paramsOf({ sort: 'date,asc', size: LIST_PAGE_SIZE });
		// The tally is collapsed before it is stored, so the collapse setting is part of the key.
		const key = keys.collapseKey('venue-counts', { ...base.keyParams, venueId: ids.join(',') });
		const { value } = await store.cached<Record<string, number>>(
			key,
			config.ttl.eventsMs,
			async () => {
				const counts: Record<string, number> = {};
				for (const id of ids) counts[id] = 0;
				for (const venueId of chunk(ids, VENUE_IDS_PER_COUNT_REQUEST)) {
					const built = paramsOf({ venueId, sort: 'date,asc', size: LIST_PAGE_SIZE });
					const { events } = await drain(built, undefined, options?.priority);
					const byVenue = new Map<string, TicketmasterEvent[]>();
					for (const event of events) {
						const id = event.venue?.id;
						if (id === undefined) continue;
						const group = byVenue.get(id);
						if (group) group.push(event);
						else byVenue.set(id, [event]);
					}
					// Collapsed per venue with the client's setting, so the number next to a venue
					// equals the length of `getEventsByVenue` for it.
					const collapse = config.collapseUpsells;
					for (const [id, group] of byVenue) {
						if (!(id in counts)) continue;
						counts[id] =
							collapse === false
								? group.length
								: collapseUpsells(group, collapse === true ? undefined : collapse).length;
					}
				}
				return counts;
			},
			{
				kind: 'venue-counts',
				refresh: options?.refresh,
				isMiss: (counts) => Object.values(counts).every((count) => count === 0),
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
