import {
	wrapWithStaleOnError,
	type Cache,
	type Logger,
	type StaleAnswerEvent,
	type StaleOnError,
} from '../core/index';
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
 * as if the source had just said so would pass a guard built on such a read, and a result
 * assembled from it would be stored again as fresh.
 */
export function cachedRead<T>(
	context: WikidataContext,
	key: string,
	fetcher: () => Promise<T>,
	options: WikidataReadOptions | undefined,
): Promise<T> {
	return wrapWithStaleOnError<T>(context.cache, key, context.ttlMs, fetcher, {
		refresh: options?.refresh === true,
		staleOnError: context.staleOnError,
		maxStaleMs: context.maxStaleMs,
		isMiss,
		onStale: context.onStale,
	});
}

/** What of a read's options the request gate sees. */
export function requestOptions(options: WikidataReadOptions | undefined): WikimediaReadOptions {
	return { priority: options?.priority };
}
