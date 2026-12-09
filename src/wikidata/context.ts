import { neverStale, type Cache, type CacheWrapOptions, type Logger } from '../core/index';
import type { WikimediaClient, WikimediaRequestOptions } from '../wikimedia/index';
import type { WikidataReadOptions } from './types';

export const WIKIDATA_HOST = 'www.wikidata.org';

/** What every reader of one client works with. */
export interface WikidataContext {
	wikimedia: WikimediaClient;
	cache: Cache;
	logger: Logger;
	ttlMs: number;
}

/**
 * The cache options of EVERY cached read here. `neverStale`: a failed read rejects instead of
 * being answered from an old copy. The cache's own fallback would hand a caller an expired
 * `[]` ("no such statement") or an expired title list as if the source had just said so; a
 * guard built on such a read would pass on it, and a result assembled from it would be stored
 * again as fresh.
 */
export function wrapOptions<T>(options: WikidataReadOptions | undefined): CacheWrapOptions<T> {
	return { refresh: options?.refresh === true, staleIfError: neverStale };
}

/** What of a read's options the request gate sees. */
export function requestOptions(options: WikidataReadOptions | undefined): WikimediaRequestOptions {
	return { priority: options?.priority };
}
