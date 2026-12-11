import { finiteNumberOf } from '../core/internal';
import { TicketmasterDeepPagingError } from './errors';
import type { TicketmasterPageInfo } from './model';
import type { TicketmasterRawPage } from './raw';

/** The API refuses `size * page >= 1000`; nothing past item 1000 can be read. */
const DEEP_PAGING_ITEMS = 1000;
const MAX_PAGE_SIZE = 200;
/** The page size of a search that names none. */
export const DEFAULT_SEARCH_PAGE_SIZE = 20;

/** A `size` option: `fallback` when it is left out; otherwise a whole number from 1 to 200
 *  (assumed: the API's largest page; a page of 200 is not verified against the live API), and
 *  anything else (a fraction, 0, 201, `NaN`, a non-number) a `RangeError`. Nothing is rounded
 *  or clamped. */
export function pageSizeOf(size: number | undefined, fallback: number): number {
	if (size === undefined) return fallback;
	if (!Number.isInteger(size) || size < 1 || size > MAX_PAGE_SIZE) {
		throw new RangeError(
			`ticketmaster: \`size\` must be a whole number from 1 to ${String(MAX_PAGE_SIZE)}, got ${String(size)}.`,
		);
	}
	return size;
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
	return Math.floor(DEEP_PAGING_ITEMS / Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(size))));
}

/** Throws `RangeError` for a page number that is not a whole number >= 0 (a call argument),
 *  and `TicketmasterDeepPagingError` for a page the API would answer with a 400. */
export function assertPageAllowed(size: number, page: number): void {
	if (!Number.isInteger(page) || page < 0) {
		throw new RangeError(
			`ticketmaster: \`page\` must be a whole number of at least 0, got ${String(page)}.`,
		);
	}
	if ((page + 1) * size > DEEP_PAGING_ITEMS) {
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
	/** Records the response carried, the ones the transform skipped included: what decides
	 *  whether the page was a full one. Default `items.length`. */
	received?: number;
	/** `page.totalElements`, when the response reported it. */
	total?: number;
}

/** The `page` object of a collection as it arrived (any value), or `{}`. */
function rawPageOf(page: unknown): Record<keyof TicketmasterRawPage, unknown> | Record<string, never> {
	return typeof page === 'object' && page !== null
		? (page as Record<keyof TicketmasterRawPage, unknown>)
		: {};
}

/** `page.totalElements` of a collection, when it is a finite number. */
export function totalOf(page: unknown): number | undefined {
	return finiteNumberOf(rawPageOf(page).totalElements);
}

/** The `page` object of a collection, or one built from what was read where the API sent
 *  none or sent a field that is not a finite number. */
export function pageInfo(page: unknown, size: number, number: number, count: number): TicketmasterPageInfo {
	const raw: Partial<Record<keyof TicketmasterRawPage, unknown>> = rawPageOf(page);
	return {
		size: finiteNumberOf(raw.size) ?? size,
		number: finiteNumberOf(raw.number) ?? number,
		totalElements: finiteNumberOf(raw.totalElements) ?? count,
		totalPages: finiteNumberOf(raw.totalPages) ?? (count > 0 ? number + 1 : 0),
	};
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
 * The event loop gets a turn between two pages: a 200-event page is large (assumed: about a
 * megabyte or more of JSON, not measured against the live API), and its parse is one
 * unsplittable task on a single-threaded runtime. The library asks for no field subset
 * (assumed: the API reference names no sparse-fieldset parameter), so the payload is not
 * trimmed on the server.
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
		const received = batch.received ?? batch.items.length;
		read += received;
		for (const item of batch.items) {
			const key = dedupeKey?.(item);
			if (key !== undefined) {
				if (seen.has(key)) continue;
				seen.add(key);
			}
			items.push(item);
		}
		if (received < pageSize || (total !== undefined && read >= total)) {
			complete = true;
			break;
		}
	}
	const result: CollectedPages<T> = { items, truncated: !complete };
	if (total !== undefined) result.total = total;
	return result;
}
