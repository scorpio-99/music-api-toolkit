import {
	DAY_MS,
	assertKnownFields,
	configFailure,
	loggerOption,
	orDefault,
	type Fail,
	nonNegativeNumber,
	optionalObject,
	resolveCache,
	resolveStaleOnError,
	safeLogger,
} from '../core/internal';
import { getClaims } from './claims';
import { WIKIDATA_PROVIDER, type WikidataContext } from './context';
import { getLabels, getSitelinks } from './entities';
import { getGenres } from './genres';
import { findEntityByExternalId, searchEntities } from './search';
import type { WikidataClient, WikidataClientConfig } from './types';

const DEFAULT_READS_TTL_MS = 7 * DAY_MS;
const DEFAULT_MAX_STALE_MS = 30 * DAY_MS;

const CONFIG_FIELDS: readonly string[] = ['wikimedia', 'cache', 'logger', 'ttl', 'staleOnError', 'onStale'];
const TTL_FIELDS: readonly string[] = ['readsMs', 'maxStaleMs'];

const fail: Fail = configFailure(WIKIDATA_PROVIDER);

/** The Wikidata readers over one shared Wikimedia client and one cache. */
export function createWikidataClient(config: WikidataClientConfig): WikidataClient {
	const wikimedia = (config as Partial<WikidataClientConfig> | null | undefined)?.wikimedia;
	if (typeof wikimedia?.action !== 'function') {
		fail('`wikimedia` is required: pass the client from `createWikimediaClient`.');
	}
	assertKnownFields(fail, '', config, CONFIG_FIELDS);
	const ttl = optionalObject(fail, 'ttl', config.ttl, TTL_FIELDS);
	const ttlMs = nonNegativeNumber(
		fail,
		'ttl.readsMs',
		orDefault(fail, 'ttl.readsMs', ttl?.readsMs, DEFAULT_READS_TTL_MS),
	);
	const maxStaleMs = nonNegativeNumber(
		fail,
		'ttl.maxStaleMs',
		orDefault(fail, 'ttl.maxStaleMs', ttl?.maxStaleMs, DEFAULT_MAX_STALE_MS),
	);
	if (config.onStale !== undefined && typeof config.onStale !== 'function') {
		fail('`onStale` must be a function.');
	}
	const context: WikidataContext = {
		wikimedia,
		cache: resolveCache(config.cache, WIKIDATA_PROVIDER),
		logger: safeLogger(loggerOption(fail, config.logger)),
		ttlMs,
		staleOnError: resolveStaleOnError(config.staleOnError, 'never', WIKIDATA_PROVIDER),
		maxStaleMs,
		onStale: config.onStale,
		searches: new Map(),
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
