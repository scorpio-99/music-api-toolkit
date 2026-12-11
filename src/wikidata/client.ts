import { ConfigError, resolveCache, resolveStaleOnError, safeLogger } from '../core/index';
import { getClaims } from './claims';
import type { WikidataContext } from './context';
import { getLabels, getSitelinks } from './entities';
import { getGenres } from './genres';
import { findEntityByExternalId, searchEntities } from './search';
import type { WikidataClient, WikidataClientConfig } from './types';

const DEFAULT_READS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const DEFAULT_MAX_STALE_MS = 30 * 24 * 60 * 60 * 1000;

const CONFIG_FIELDS: readonly string[] = ['wikimedia', 'cache', 'logger', 'ttl', 'staleOnError', 'onStale'];
const TTL_FIELDS: readonly string[] = ['readsMs', 'maxStaleMs'];

function fail(message: string): never {
	throw new ConfigError(`wikidata: ${message}`, { provider: 'wikidata' });
}

/** An option under a name the client does not read is a mistake the caller cannot see: the
 *  default would apply without a word. */
function assertKnownFields(where: string, value: object, known: readonly string[]): void {
	for (const field of Object.keys(value)) {
		if (!known.includes(field)) {
			fail(`unknown option \`${where}${field}\`; the options are ${known.join(', ')}.`);
		}
	}
}

/** `value` when it is an object, `undefined` when it is left out; anything else is refused. */
function optionalObject<T extends object>(
	name: string,
	value: T | undefined,
	known: readonly string[],
): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		fail(`\`${name}\` must be an object.`);
	}
	assertKnownFields(`${name}.`, value, known);
	return value;
}

/** The Wikidata readers over one shared Wikimedia client and one cache. */
export function createWikidataClient(config: WikidataClientConfig): WikidataClient {
	const wikimedia = config?.wikimedia;
	if (typeof wikimedia?.action !== 'function') {
		fail('`wikimedia` is required: pass the client from `createWikimediaClient`.');
	}
	assertKnownFields('', config, CONFIG_FIELDS);
	const ttl = optionalObject('ttl', config.ttl, TTL_FIELDS);
	// `null` is not "left out": only a missing value takes the default.
	const ttlMs = ttl?.readsMs === undefined ? DEFAULT_READS_TTL_MS : ttl.readsMs;
	if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
		fail(`\`ttl.readsMs\` must be a positive number, got ${String(ttlMs)}.`);
	}
	const maxStaleMs = ttl?.maxStaleMs === undefined ? DEFAULT_MAX_STALE_MS : ttl.maxStaleMs;
	if (typeof maxStaleMs !== 'number' || !Number.isFinite(maxStaleMs) || maxStaleMs < 0) {
		fail(`\`ttl.maxStaleMs\` must be a non-negative number, got ${String(maxStaleMs)}.`);
	}
	if (config.onStale !== undefined && typeof config.onStale !== 'function') {
		fail('`onStale` must be a function.');
	}
	const context: WikidataContext = {
		wikimedia,
		cache: resolveCache(config.cache, 'wikidata'),
		logger: safeLogger(config.logger),
		ttlMs,
		staleOnError: resolveStaleOnError(config.staleOnError, 'never', 'wikidata'),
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
