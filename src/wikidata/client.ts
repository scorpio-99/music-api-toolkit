import { ConfigError, resolveCache, safeLogger } from '../core/index';
import { getClaims } from './claims';
import type { WikidataContext } from './context';
import { getLabels, getSitelinks } from './entities';
import { getGenres } from './genres';
import { findEntityByExternalId, searchEntities } from './search';
import type { WikidataClient, WikidataClientConfig } from './types';

const DEFAULT_READS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The Wikidata readers over one shared Wikimedia client and one cache. */
export function createWikidataClient(config: WikidataClientConfig): WikidataClient {
	const wikimedia = config?.wikimedia;
	if (typeof wikimedia?.action !== 'function') {
		throw new ConfigError(
			'wikidata: `wikimedia` is required: pass the client from `createWikimediaClient`.',
			{
				provider: 'wikidata',
			},
		);
	}
	const ttlMs = config.ttl?.readsMs ?? DEFAULT_READS_TTL_MS;
	if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
		throw new ConfigError(`wikidata: \`ttl.readsMs\` must be a positive number, got ${String(ttlMs)}.`, {
			provider: 'wikidata',
		});
	}
	const context: WikidataContext = {
		wikimedia,
		cache: resolveCache(config.cache),
		logger: safeLogger(config.logger),
		ttlMs,
	};

	return {
		findEntityByExternalId: (property, value, options) =>
			findEntityByExternalId(context, property, value, options),
		getSitelinks: (qids, options) => getSitelinks(context, qids, options),
		getLabels: (qids, options) => getLabels(context, qids, options),
		getClaims: (qid, property, options) => getClaims(context, qid, property, options),
		getGenres: (qid, options) => getGenres(context, qid, options),
		searchEntities: (text, options) => searchEntities(context, text, options),
	};
}
