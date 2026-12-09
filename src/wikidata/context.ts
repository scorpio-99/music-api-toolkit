import type { Cache, Logger } from '../core/index';
import type { WikimediaClient } from '../wikimedia/index';

export const WIKIDATA_HOST = 'www.wikidata.org';

/** What every reader of one client works with. */
export interface WikidataContext {
	wikimedia: WikimediaClient;
	cache: Cache;
	logger: Logger;
	ttlMs: number;
}
