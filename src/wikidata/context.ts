import {
	deepFreeze,
	wrapWithStaleOnError,
	type Cache,
	type Logger,
	type StaleAnswerEvent,
	type StaleOnError,
} from '../core/index';
import type { WikidataEntitySearchCandidate } from './types';
import type { WikimediaClient, WikimediaReadOptions } from '../wikimedia/index';
import type { WikidataReadOptions } from './types';

export const WIKIDATA_HOST = 'www.wikidata.org';

/** What every reader of one client works with. */
export interface WikidataContext {
	wikimedia: WikimediaClient;
	cache: Cache;
	logger: Logger;
	ttlMs: number;
	staleOnError: StaleOnError;
	maxStaleMs: number;
	onStale: ((event: StaleAnswerEvent) => unknown) | undefined;
	/** Entity searches in flight by what they ask: identical concurrent searches share one
	 *  request (the search is not cached, so nothing else joins them). */
	searches: Map<string, Promise<readonly WikidataEntitySearchCandidate[]>>;
}

/** A stored answer that says "nothing there": no item, no statement, no label, no title. The
 *  cache refuses `null` itself. */
function isMiss(value: unknown): boolean {
	if (Array.isArray(value)) return value.length === 0;
	if (typeof value !== 'object' || value === null) return false;
	const titles = (value as { titles?: unknown }).titles;
	return typeof titles === 'object' && titles !== null && Object.keys(titles).length === 0;
}

/**
 * EVERY cached read of this module. By default (`staleOnError: 'never'`) a failed read rejects
 * instead of being answered from an old copy. Under another mode an older copy may answer, but
 * never a stored miss: an expired `[]` ("no such statement") or an expired "no item" handed out
 * as if the source had just said so would pass a guard built on such a read.
 *
 * The value is deep-frozen when it is stored and when it is read back (core's `deepFreeze`
 * rule): every caller of a key gets the same object.
 */
export async function cachedRead<T>(
	context: WikidataContext,
	key: string,
	fetcher: () => Promise<T>,
	options: WikidataReadOptions | undefined,
): Promise<T> {
	const value = await wrapWithStaleOnError<T>(
		context.cache,
		key,
		context.ttlMs,
		async () => deepFreeze(await fetcher()),
		{
			refresh: options?.refresh === true,
			staleOnError: context.staleOnError,
			maxStaleMs: context.maxStaleMs,
			isMiss,
			onStale: context.onStale,
		},
	);
	return deepFreeze(value);
}

/**
 * The context for the reads a result is ASSEMBLED from (genres from claims and labels): every
 * failure of a part surfaces. Only the assembled key itself may then be answered from an older
 * copy of its own, with its own age; a whole built from a part's old copy would be stored as a
 * fresh value, with a full lifetime and an age of zero.
 */
export function partsContext(context: WikidataContext): WikidataContext {
	return context.staleOnError === 'never' ? context : { ...context, staleOnError: 'never' };
}

/** Tells the caller's `onStale` about `event`; what it throws or rejects with is dropped. */
export function reportStale(context: WikidataContext, event: StaleAnswerEvent): void {
	if (context.onStale === undefined) return;
	try {
		const returned: unknown = context.onStale(event);
		if (typeof (returned as { then?: unknown } | null)?.then === 'function') {
			(returned as PromiseLike<unknown>).then(undefined, () => undefined);
		}
	} catch {
		// An observer cannot fail the read it observes.
	}
}

/** What of a read's options the request gate sees: its priority, the call it belongs to and
 *  its queue bound. A read that joins a request in flight shares that request's. */
export function requestOptions(options: WikidataReadOptions | undefined): WikimediaReadOptions {
	const request: WikimediaReadOptions = { priority: options?.priority };
	if (options?.ticket !== undefined) request.ticket = options.ticket;
	if (options?.maxQueueMs !== undefined) request.maxQueueMs = options.maxQueueMs;
	return request;
}
