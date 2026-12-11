import { foldName } from '../core/internal';
import type { TicketmasterContext } from './context';
import type {
	TicketmasterReadOptions,
	TicketmasterGeoCircle,
	TicketmasterPage,
	TicketmasterVenue,
	TicketmasterVenueSearchOptions,
} from './model';
import { DEFAULT_SEARCH_PAGE_SIZE, assertPageAllowed, pageInfo, pageSizeOf } from './paging';
import { countryCodeOf, geoParams, resourceId } from './params';
import type { TicketmasterParams } from './params';
import type { TicketmasterRawCollection, TicketmasterRawVenue } from './raw';
import { toTicketmasterVenue } from './transform';
import { requestOptionsOf } from './transport';

function keyPart(value: string | undefined): string {
	return typeof value === 'string' ? foldName(value) : '';
}

/**
 * The venue index holds dead and duplicate records of one hall. Merges venues with the same
 * name, city, state and country (compared after `foldName`: case, diacritics, outer
 * whitespace) and keeps the record with the larger `upcomingEventsTotal`. A venue without a
 * name or without a city is kept as it is: "same name, place unknown" is no evidence of one
 * hall. Order: first appearance.
 */
export function dedupeTicketmasterVenues(venues: readonly TicketmasterVenue[]): TicketmasterVenue[] {
	const byKey = new Map<string, TicketmasterVenue>();
	let unplaced = 0;
	for (const venue of venues) {
		const name = keyPart(venue.name);
		const city = keyPart(venue.city);
		const key =
			name === '' || city === ''
				? `#${String(unplaced++)}`
				: [name, city, keyPart(venue.stateCode), keyPart(venue.countryCode)].join('|');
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

	// Venue queries carry no segment (assumed: the endpoint has none).
	function pageParams(
		lead: TicketmasterParams,
		options: TicketmasterVenueSearchOptions | undefined,
	): { params: TicketmasterParams; size: number; number: number } {
		const size = pageSizeOf(options?.size, DEFAULT_SEARCH_PAGE_SIZE);
		const number = options?.page ?? 0;
		assertPageAllowed(size, number);
		const params: TicketmasterParams = { locale: config.locale, ...lead };
		const countryCode = countryCodeOf(options?.countryCode);
		if (countryCode !== undefined) params.countryCode = countryCode;
		if (options?.sort !== undefined) params.sort = options.sort;
		params.size = String(size);
		if (number > 0) params.page = String(number);
		return { params, size, number };
	}

	async function fetchVenues(
		params: TicketmasterParams,
		size: number,
		number: number,
		options: TicketmasterReadOptions | undefined,
	): Promise<TicketmasterPage<TicketmasterVenue>> {
		const data = (await transport.get('/venues.json', params, requestOptionsOf(options))) as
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
		if (typeof keyword !== 'string') throw new TypeError('ticketmaster: the keyword must be a string.');
		const { params, size, number } = pageParams({ keyword: keyword.trim() }, options);
		const { value } = await store.memoized(
			keys.imageKey('venues:search', params),
			config.ttl.searchMs,
			() => fetchVenues(params, size, number, options),
			options?.refresh,
		);
		return value;
	}

	async function searchVenuesNear(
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
		options?: TicketmasterReadOptions,
	): Promise<TicketmasterVenue | null> {
		const venueId = resourceId(id);
		const { value } = await store.cached<TicketmasterVenue | null>(
			keys.imageKey('venue', { id: venueId, locale: config.locale }),
			config.ttl.venuesMs,
			async () => {
				const data = (await transport.get(
					`/venues/${encodeURIComponent(venueId)}.json`,
					{ locale: config.locale },
					{ ...requestOptionsOf(options), goneIsNull: true },
				)) as TicketmasterRawVenue | null;
				if (data === null) return null;
				return toTicketmasterVenue(data, { images: config.images });
			},
			{ kind: 'venue', refresh: options?.refresh },
		);
		return value;
	}

	return { searchVenues, searchVenuesNear, getVenue };
}
