import type { TicketmasterContext } from './context';
import type {
	TicketmasterAttraction,
	TicketmasterAttractionSearchOptions,
	TicketmasterCallOptions,
	TicketmasterPage,
	TicketmasterPageInfo,
} from './model';
import { assertPageAllowed, clampPageSize } from './paging';
import { cacheKey } from './params';
import type { TicketmasterParams } from './params';
import type { TicketmasterRawAttraction, TicketmasterRawCollection, TicketmasterRawPage } from './raw';
import { toTicketmasterAttraction } from './transform';

const SEARCH_PAGE_SIZE = 20;

/** The `page` object of a collection, or one built from what was read when the API sent none. */
export function pageInfo(
	page: TicketmasterRawPage | undefined,
	size: number,
	number: number,
	count: number,
): TicketmasterPageInfo {
	return {
		size: page?.size ?? size,
		number: page?.number ?? number,
		totalElements: page?.totalElements ?? count,
		totalPages: page?.totalPages ?? (count > 0 ? number + 1 : 0),
	};
}

export function createTicketmasterAttractionsApi(context: TicketmasterContext) {
	const { config, transport, store } = context;

	async function searchAttractions(
		keyword: string,
		options?: TicketmasterAttractionSearchOptions,
	): Promise<TicketmasterPage<TicketmasterAttraction>> {
		const size = clampPageSize(options?.size, SEARCH_PAGE_SIZE);
		const number = options?.page ?? 0;
		assertPageAllowed(size, number);
		const params: TicketmasterParams = { locale: config.locale };
		const segmentId = options?.segmentId === undefined ? config.segmentId : options.segmentId;
		if (segmentId !== null && segmentId !== '') params.segmentId = segmentId;
		params.keyword = keyword.trim();
		params.size = String(size);
		if (number > 0) params.page = String(number);

		// Memo only: a typed search term must not churn a persistent cache.
		const { value } = await store.memoized(
			cacheKey('attractions:search', params),
			config.ttl.search,
			async () => {
				const data = (await transport.get('/attractions.json', params, {
					priority: options?.priority,
				})) as TicketmasterRawCollection<'attractions', TicketmasterRawAttraction> | null | undefined;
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

	/** The single-resource path is taken per Ticketmaster documentation. */
	async function getAttraction(
		id: string,
		options?: TicketmasterCallOptions,
	): Promise<TicketmasterAttraction | null> {
		const { value } = await store.cached<TicketmasterAttraction | null>(
			cacheKey('attraction', { id, locale: config.locale }),
			config.ttl.venues,
			async () => {
				const data = (await transport.get(
					`/attractions/${encodeURIComponent(id)}.json`,
					{ locale: config.locale },
					{ priority: options?.priority, goneIsNull: true },
				)) as TicketmasterRawAttraction | null;
				if (data === null || typeof data !== 'object') return null;
				return toTicketmasterAttraction(data, { images: config.images });
			},
			{ refresh: options?.refresh, isMiss: (attraction) => attraction === null },
		);
		return value;
	}

	return { searchAttractions, getAttraction };
}

export type TicketmasterAttractionsApi = ReturnType<typeof createTicketmasterAttractionsApi>;
