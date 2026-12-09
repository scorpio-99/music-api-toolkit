import { TicketmasterDeepPagingError } from './errors';

/** The API refuses `size * page >= 1000`; nothing past item 1000 can be read. */
const DEEP_PAGING_ITEMS = 1000;
const MAX_PAGE_SIZE = 200;

/** `size` as the API accepts it: a whole number in 1..200. */
export function clampPageSize(size: number | undefined, fallback: number): number {
	const value = size === undefined || !Number.isFinite(size) ? fallback : Math.floor(size);
	return Math.min(MAX_PAGE_SIZE, Math.max(1, value));
}

/**
 * THE rule for a `maxItems` option, read by every method that takes one: left out, there is no
 * limit; given, it is a whole number of at least 1, and anything else (0, a negative number, a
 * fraction, `NaN`, an infinity, a non-number) is a `RangeError`. Nothing is rounded.
 */
export function maxItemsOf(value: number | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (!Number.isInteger(value) || value < 1) {
		throw new RangeError(
			`ticketmaster: \`maxItems\` must be a whole number of at least 1, got ${String(value)}.`,
		);
	}
	return value;
}

/** How many pages of `size` can be read: 10 at 100, 5 at 200. A page is allowed only when
 *  `(page + 1) * size <= 1000`, which satisfies the API's rule for every size and never asks
 *  for a page reaching past item 1000. */
export function ticketmasterMaxPagesFor(size: number): number {
	return Math.floor(DEEP_PAGING_ITEMS / clampPageSize(size, 1));
}

/** Throws `TicketmasterDeepPagingError` for a page the API would answer with a 400. */
export function assertPageAllowed(size: number, page: number): void {
	if (!Number.isInteger(page) || page < 0 || (page + 1) * size > DEEP_PAGING_ITEMS) {
		throw new TicketmasterDeepPagingError(
			`ticketmaster: page ${String(page)} at size ${String(size)} is past the deep-paging cap ((page + 1) * size must be <= 1000)`,
			{ size, page },
		);
	}
}

/** A macrotask boundary. A microtask would not do: it drains before the event loop turns, so
 *  input queued meanwhile still waits. */
function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, 0);
	});
}

export interface PageBatch<T> {
	items: T[];
	/** `page.totalElements`, when the response reported it. */
	total?: number;
}

export interface CollectPagesOptions<T> {
	/** A page shorter than this is the last one. */
	pageSize: number;
	/** Ceiling on requests. */
	maxPages: number;
	/** Drops repeats across pages; an item without a key is kept. */
	dedupeKey?: (item: T) => string | undefined;
	/** Runs between two pages. Default: one macrotask. */
	onPageBoundary?: () => Promise<void>;
}

export interface CollectedPages<T> {
	items: T[];
	/** `total` of the first page. */
	total?: number;
	/** The ceiling stopped the read while more items were to be expected. */
	truncated: boolean;
}

/**
 * Reads pages 0..`maxPages - 1` until one comes back short (or the reported total is reached).
 *
 * One page is never trusted to be the list: a date-ascending page shared by many attractions
 * fills with near-term events, and one two months out silently never arrives.
 *
 * The event loop gets a turn between two pages: a 200-event page is well over a megabyte of
 * JSON, and its parse is one unsplittable task on a single-threaded runtime. The API has no
 * sparse-fieldset parameter, so the payload cannot be trimmed on the server.
 *
 * Page snapshots shift between requests, so the same item can sit on two pages: `dedupeKey`.
 */
export async function collectPages<T>(
	fetchPage: (page: number) => Promise<PageBatch<T>>,
	options: CollectPagesOptions<T>,
): Promise<CollectedPages<T>> {
	const { pageSize, maxPages, dedupeKey } = options;
	const onPageBoundary = options.onPageBoundary ?? yieldToEventLoop;
	const items: T[] = [];
	const seen = new Set<string>();
	let total: number | undefined;
	let read = 0;
	let complete = maxPages < 1;

	for (let page = 0; page < maxPages; page++) {
		if (page > 0) await onPageBoundary();
		const batch = await fetchPage(page);
		if (page === 0) total = batch.total;
		read += batch.items.length;
		for (const item of batch.items) {
			const key = dedupeKey?.(item);
			if (key !== undefined) {
				if (seen.has(key)) continue;
				seen.add(key);
			}
			items.push(item);
		}
		if (batch.items.length < pageSize || (total !== undefined && read >= total)) {
			complete = true;
			break;
		}
	}
	const result: CollectedPages<T> = { items, truncated: !complete };
	if (total !== undefined) result.total = total;
	return result;
}
