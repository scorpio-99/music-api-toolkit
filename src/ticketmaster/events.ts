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
import { cacheKey, chunk, eventParams, uniqueSorted } from './params';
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

export function createTicketmasterEventsApi(context: TicketmasterContext) {
	const { config, transport, store, eventIndex, packageMemo } = context;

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
		for (const event of events) {
			if (event.packages !== undefined && event.id !== '') packageMemo.set(event.id, event.packages);
		}
	}

	function withPackages(event: TicketmasterEvent): TicketmasterEvent {
		if (event.packages !== undefined) return event;
		const packages = packageMemo.get(event.id);
		return packages === undefined ? event : { ...event, packages };
	}

	/** The steps every list answer goes through: undated filter, upsell collapse, undated
	 *  last, package memo, and (for a network answer) the event index. */
	function finishEvents(
		stored: readonly TicketmasterEvent[],
		options: TicketmasterListOptions | undefined,
		fromNetwork: boolean,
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
		if (fromNetwork) {
			for (const event of events) if (event.id !== '') eventIndex.set(event.id, event);
		}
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
		const key = cacheKey('events:list', keyParams);
		function fetcher(): Promise<StoredEventList> {
			return drain(built, maxItems, options?.priority);
		}
		if (built.params.keyword !== undefined) {
			return store.memoized(key, config.ttl.search, fetcher, options?.refresh);
		}
		return store.cached(key, config.ttl.events, fetcher, { refresh: options?.refresh });
	}

	async function listEvents(
		query: TicketmasterEventQuery,
		options?: TicketmasterListOptions,
	): Promise<TicketmasterEventList> {
		const { value, fromNetwork } = await loadList(query, options);
		const list: TicketmasterEventList = {
			events: finishEvents(value.events, options, fromNetwork),
			truncated: value.truncated,
		};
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
		const key = cacheKey('events:page', { ...built.keyParams, page: String(number) });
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
				? await store.memoized(key, config.ttl.search, fetcher, options?.refresh)
				: await store.cached(key, config.ttl.events, fetcher, { refresh: options?.refresh });
		// A page keeps the API's order: the undated events are not moved.
		const collapse = config.collapseUpsells;
		const items =
			collapse === false
				? [...value.items]
				: collapseUpsells(value.items, collapse === true ? undefined : collapse);
		rememberPackages(items);
		if (fromNetwork) for (const event of items) if (event.id !== '') eventIndex.set(event.id, event);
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
		const seen = new Set<string>();
		let fromNetwork = false;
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
				fromNetwork ||= result.fromNetwork;
				truncated ||= result.value.truncated;
				total =
					total === undefined || result.value.total === undefined
						? undefined
						: total + result.value.total;
				for (const event of result.value.events) {
					if (event.id !== '') {
						if (seen.has(event.id)) continue;
						seen.add(event.id);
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

		const events = finishEvents(loaded, options, fromNetwork);
		if (chunks.length > 1) events.sort(compareEventsByStart);
		// A shorter list returned silently would read as "these artists have no events".
		if (failed > 0) throw new TicketmasterIncompleteResultError(events, failed, chunks.length, lastError);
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
		const indexed = eventIndex.get(id);
		if (indexed !== undefined && options?.refresh !== true) return withPackages(indexed);

		const key = cacheKey('event', { id, locale: config.locale });
		let event: TicketmasterEvent | null;
		try {
			const result = await store.cached<TicketmasterEvent | null>(
				key,
				config.ttl.event,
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
					if (fetched.id !== '') eventIndex.set(fetched.id, fetched);
					return fetched;
				},
				{ refresh: options?.refresh, isMiss: (value) => value === null },
			);
			event = result.value;
			if (event === null && result.fromNetwork) eventIndex.delete(id);
		} catch (error) {
			// The stored copy had its turn inside the store; the list-fed index is what is left.
			if (indexed !== undefined) return withPackages(indexed);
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
		const key = cacheKey('venue-counts', { ...base.keyParams, venueId: ids.join(',') });
		const { value } = await store.cached<Record<string, number>>(
			key,
			config.ttl.events,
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
			{ refresh: options?.refresh },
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
