import type { TicketmasterContext } from './context';
import type {
	TicketmasterAttraction,
	TicketmasterAttractionSearchOptions,
	TicketmasterReadOptions,
	TicketmasterPage,
} from './model';
import { DEFAULT_SEARCH_PAGE_SIZE, assertPageAllowed, pageInfo, pageSizeOf } from './paging';
import { pinSegment, resourceId } from './params';
import type { TicketmasterParams } from './params';
import type { TicketmasterRawAttraction, TicketmasterRawCollection } from './raw';
import { toTicketmasterAttraction } from './transform';
import { requestOptionsOf } from './transport';

export function createTicketmasterAttractionsApi(context: TicketmasterContext) {
	const { config, transport, store, keys } = context;

	async function searchAttractions(
		keyword: string,
		options?: TicketmasterAttractionSearchOptions,
	): Promise<TicketmasterPage<TicketmasterAttraction>> {
		if (typeof keyword !== 'string') throw new TypeError('ticketmaster: the keyword must be a string.');
		const size = pageSizeOf(options?.size, DEFAULT_SEARCH_PAGE_SIZE);
		const number = options?.page ?? 0;
		assertPageAllowed(size, number);
		const params: TicketmasterParams = { locale: config.locale };
		pinSegment(params, options?.segmentId === undefined ? config.segmentId : options.segmentId);
		params.keyword = keyword.trim();
		params.size = String(size);
		if (number > 0) params.page = String(number);

		// Memo only: a typed search term must not churn a persistent cache.
		const { value } = await store.memoized(
			keys.imageKey('attractions:search', params),
			config.ttl.searchMs,
			async () => {
				const data = (await transport.get('/attractions.json', params, requestOptionsOf(options))) as
					TicketmasterRawCollection<'attractions', TicketmasterRawAttraction> | null | undefined;
				const raw = Array.isArray(data?._embedded?.attractions) ? data._embedded.attractions : [];
				const items = raw
					.filter((attraction) => typeof attraction?.id === 'string' && attraction.id !== '')
					.map((attraction) => toTicketmasterAttraction(attraction, { images: config.images }));
				return { items, page: pageInfo(data?.page, size, number, items.length) };
			},
			options?.refresh,
		);
		return value;
	}

	/** The single-resource path is taken per Ticketmaster documentation. Kept for
	 *  `ttl.attractionsMs`, like the candidates of the resolve: one record type, one reading. */
	async function getAttraction(
		id: string,
		options?: TicketmasterReadOptions,
	): Promise<TicketmasterAttraction | null> {
		const attractionId = resourceId(id);
		const { value } = await store.cached<TicketmasterAttraction | null>(
			keys.imageKey('attraction', { id: attractionId, locale: config.locale }),
			config.ttl.attractionsMs,
			async () => {
				const data = (await transport.get(
					`/attractions/${encodeURIComponent(attractionId)}.json`,
					{ locale: config.locale },
					{ ...requestOptionsOf(options), goneIsNull: true },
				)) as TicketmasterRawAttraction | null;
				if (data === null) return null;
				return toTicketmasterAttraction(data, { images: config.images });
			},
			{ kind: 'attraction', refresh: options?.refresh },
		);
		return value;
	}

	return { searchAttractions, getAttraction };
}
