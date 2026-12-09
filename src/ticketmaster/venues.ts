import { pageInfo } from './attractions';
import type { TicketmasterContext } from './context';
import type {
	TicketmasterCallOptions,
	TicketmasterGeoCircle,
	TicketmasterPage,
	TicketmasterVenue,
	TicketmasterVenueSearchOptions,
} from './model';
import { assertPageAllowed, clampPageSize } from './paging';
import { geoParams } from './params';
import type { TicketmasterParams } from './params';
import type { TicketmasterRawCollection, TicketmasterRawVenue } from './raw';
import { toTicketmasterVenue } from './transform';

const SEARCH_PAGE_SIZE = 20;

/**
 * The venue index holds dead and duplicate records of one hall. Merges venues with the same
 * name and city (lower-cased, trimmed) and keeps the record with the larger
 * `upcomingEventsTotal`; a venue without a name is kept as it is. Order: first appearance.
 */
export function dedupeVenues(venues: readonly TicketmasterVenue[]): TicketmasterVenue[] {
	const byKey = new Map<string, TicketmasterVenue>();
	let nameless = 0;
	for (const venue of venues) {
		const name = venue.name?.trim().toLowerCase();
		const key =
			name === undefined || name === ''
				? `#${String(nameless++)}`
				: `${name}|${(venue.city ?? '').trim().toLowerCase()}`;
		const previous = byKey.get(key);
		if (
			previous === undefined ||
			(previous.upcomingEventsTotal ?? 0) < (venue.upcomingEventsTotal ?? 0)
		) {
			byKey.set(key, venue);
		}
	}
	return [...byKey.values()];
}

export function createTicketmasterVenuesApi(context: TicketmasterContext) {
	const { config, transport, store, keys } = context;

	// Venue queries carry no segment: the endpoint has none.
	function pageParams(
		lead: TicketmasterParams,
		options: TicketmasterVenueSearchOptions | undefined,
	): { params: TicketmasterParams; size: number; number: number } {
		const size = clampPageSize(options?.size, SEARCH_PAGE_SIZE);
		const number = options?.page ?? 0;
		assertPageAllowed(size, number);
		const params: TicketmasterParams = { locale: config.locale, ...lead };
		if (options?.countryCode !== undefined && options.countryCode !== '')
			params.countryCode = options.countryCode;
		if (options?.sort !== undefined) params.sort = options.sort;
		params.size = String(size);
		if (number > 0) params.page = String(number);
		return { params, size, number };
	}

	async function fetchVenues(
		params: TicketmasterParams,
		size: number,
		number: number,
		options: TicketmasterCallOptions | undefined,
	): Promise<TicketmasterPage<TicketmasterVenue>> {
		const data = (await transport.get('/venues.json', params, { priority: options?.priority })) as
			TicketmasterRawCollection<'venues', TicketmasterRawVenue> | null | undefined;
		const raw = Array.isArray(data?._embedded?.venues) ? data._embedded.venues : [];
		const items = raw
			.filter((venue) => typeof venue?.id === 'string' && venue.id !== '')
			.map((venue) => toTicketmasterVenue(venue, { images: config.images }));
		return { items, page: pageInfo(data?.page, size, number, items.length) };
	}

	async function searchVenues(
		keyword: string,
		options?: TicketmasterVenueSearchOptions,
	): Promise<TicketmasterPage<TicketmasterVenue>> {
		const { params, size, number } = pageParams({ keyword: keyword.trim() }, options);
		const { value } = await store.memoized(
			keys.imageKey('venues:search', params),
			config.ttl.searchMs,
			() => fetchVenues(params, size, number, options),
			options?.refresh,
		);
		return value;
	}

	async function getVenuesNear(
		center: TicketmasterGeoCircle,
		options?: TicketmasterVenueSearchOptions,
	): Promise<TicketmasterPage<TicketmasterVenue>> {
		const { params, size, number } = pageParams(geoParams(center, config.coordinateDecimals), {
			...options,
			sort: options?.sort ?? 'relevance,desc',
		});
		const { value } = await store.cached(
			keys.imageKey('venues:near', params),
			config.ttl.venuesMs,
			() => fetchVenues(params, size, number, options),
			// An empty page past its TTL does not answer a failed request with "no venues".
			{ kind: 'venues:near', refresh: options?.refresh, isMiss: (page) => page.items.length === 0 },
		);
		return value;
	}

	/** The single-resource path is taken per Ticketmaster documentation. */
	async function getVenue(
		id: string,
		options?: TicketmasterCallOptions,
	): Promise<TicketmasterVenue | null> {
		const { value } = await store.cached<TicketmasterVenue | null>(
			keys.imageKey('venue', { id, locale: config.locale }),
			config.ttl.venuesMs,
			async () => {
				const data = (await transport.get(
					`/venues/${encodeURIComponent(id)}.json`,
					{ locale: config.locale },
					{ priority: options?.priority, goneIsNull: true },
				)) as TicketmasterRawVenue | null;
				if (data === null || typeof data !== 'object') return null;
				return toTicketmasterVenue(data, { images: config.images });
			},
			{ kind: 'venue', refresh: options?.refresh },
		);
		return value;
	}

	return { searchVenues, getVenuesNear, getVenue };
}

export type TicketmasterVenuesApi = ReturnType<typeof createTicketmasterVenuesApi>;
