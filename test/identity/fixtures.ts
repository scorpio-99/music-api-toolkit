import { vi } from 'vitest';
import {
	RateLimitError,
	createMemoryCache,
	type Cache,
	type CacheWrapOptions,
	type MemoryCacheOptions,
} from '../../src/core/index';
import {
	createIdentityBridge,
	type IdentityBridge,
	type IdentityBridgeConfig,
} from '../../src/identity/index';
import { IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY } from '../../src/identity/home-wiki';
import { configTag } from '../../src/identity/keys';
import type {
	MusicBrainzArtistUrlRelation,
	MusicBrainzClient,
	MusicBrainzReadOptions,
} from '../../src/musicbrainz/index';
import { createWikidataClient, type WikidataTtlConfig } from '../../src/wikidata/index';
import { createWikimediaClient } from '../../src/wikimedia/index';
import { DAY_MS, HOUR_MS, fakeResponse, settle, tick, type FakeResponseInit } from '../core/helpers';
import {
	TEST_USER_AGENT,
	claims,
	entities,
	rankedClaim,
	searchHit,
	searchNone,
	sitelinksOf,
} from '../wikidata/helpers';

export { DAY_MS, HOUR_MS };
export { rejectionOf } from '../core/helpers';
export {
	TEST_USER_AGENT,
	claims,
	errorBody,
	labelsOf,
	rankedClaim,
	searchHit,
	searchNone,
} from '../wikidata/helpers';

export const APPLE_ID = '1000000001';
export const OTHER_APPLE_ID = '1000000099';
export const Q1 = 'Q9000001';
export const Q2 = 'Q9000002';
export const Q3 = 'Q9000003';
export const MBID_A = '00000000-0000-4000-8000-00000000000a';
export const MBID_B = '00000000-0000-4000-8000-00000000000b';

/** The P2850 search for `APPLE_ID`, as the world names it. */
export const SEARCH = `search:P2850=${APPLE_ID}`;
export const NAME = 'Example Artist';
/** The name search for `NAME`, as the world names it. */
export const NAMES = `names:${NAME}`;
export const BY_NAME = { allowNameMatch: true, artistName: NAME } as const;
/** The error code of a Wikidata answer that failed on the server. */
export const DB_ERROR = 'internal_api_error_DBQueryError';
/** An HTTP failure for any route. */
export const DOWN: FakeResponseInit = { status: 500, body: {} };
/** The config tag of a bridge with the default `languages` and home-edition table: the part of
 *  its cache keys that keeps bridges with other settings apart. */
export const CONFIG = configTag(['en'], IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY);
/** The pause before the one retry of a failed sitelinks read (src/identity/entity-details.ts). */
export const SITELINKS_RETRY_PAUSE_MS = 400;

/** The request kinds a test routes: `search:P2850=<id>`, `search:P434=<mbid>`,
 *  `sitelinks:<qid>`, `labels:<qid>`, `claims:<qid>:<property>`, `names:<text>`. A list is
 *  answered in order and its last entry repeats. */
export type Routes = Record<string, FakeResponseInit | FakeResponseInit[]>;

function kindOf(params: URLSearchParams): string {
	const action = params.get('action');
	if (action === 'query') return `search:${(params.get('gsrsearch') ?? '').replace('haswbstatement:', '')}`;
	if (action === 'wbgetentities') return `${params.get('props')}:${params.get('ids')}`;
	if (action === 'wbgetclaims') return `claims:${params.get('entity')}:${params.get('property')}`;
	if (action === 'wbsearchentities') return `names:${params.get('search')}`;
	return `unknown:${action}`;
}

/** An entities answer carrying the Wikipedia titles of one item, by edition. */
export function sitelinks(qid: string, titles: Record<string, string>): FakeResponseInit {
	const bySite: Record<string, string> = {};
	for (const [edition, title] of Object.entries(titles))
		bySite[`${edition.replace(/-/g, '_')}wiki`] = title;
	return entities({ [qid]: sitelinksOf(bySite) });
}

/** An item that does not exist (deleted). */
export function missingEntity(qid: string): FakeResponseInit {
	return entities({ [qid]: null });
}

/** A claims answer with one normal-rank statement per value. */
export function claimValues(property: string, ...values: unknown[]): FakeResponseInit {
	return claims(property, ...values.map((value) => rankedClaim(value)));
}

export interface NameCandidate {
	id: string;
	label?: string;
	/** The hit came through this alias: `match.type` is `'alias'` and the answer lists it under
	 *  `aliases`, as `wbsearchentities` does. */
	alias?: string;
	/** The hit came through the label in another language (`de`), with this text. */
	otherLabel?: string;
}

/** A `wbsearchentities` answer in the shape the API sends. */
export function searchCandidates(...candidates: NameCandidate[]): FakeResponseInit {
	return {
		body: {
			searchinfo: { search: NAME },
			search: candidates.map((candidate, index) => {
				const match =
					candidate.alias !== undefined
						? { type: 'alias', language: 'en', text: candidate.alias }
						: candidate.otherLabel !== undefined
							? { type: 'label', language: 'de', text: candidate.otherLabel }
							: { type: 'label', language: 'en', text: candidate.label };
				return {
					id: candidate.id,
					title: candidate.id,
					pageid: 1000 + index,
					repository: 'wikidata',
					url: `//www.wikidata.org/wiki/${candidate.id}`,
					concepturi: `http://www.wikidata.org/entity/${candidate.id}`,
					display: { label: { value: candidate.label, language: 'en' } },
					label: candidate.label,
					...(candidate.alias === undefined ? {} : { aliases: [candidate.alias] }),
					match,
				};
			}),
			'search-continue': candidates.length,
			success: 1,
		},
	};
}

/** An artist no identifier reaches, and one item that carries the exact name and an MBID. */
export function matchable(extra: Routes = {}): Routes {
	return {
		[SEARCH]: searchNone(),
		[NAMES]: searchCandidates({ id: Q1, label: NAME }),
		[`claims:${Q1}:P434`]: claimValues('P434', MBID_A),
		[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist (band)' }),
		...extra,
	};
}

/** An artist the P2850 search names, with an article and a MusicBrainz id. */
export function bridgedRoutes(): Routes {
	return {
		[SEARCH]: searchHit(Q1, 3),
		[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		[`claims:${Q1}:P434`]: claimValues('P434', MBID_A),
	};
}

/** Every route of `routes` fails from now on. */
export function takeDown(routes: Routes): void {
	for (const kind of Object.keys(routes)) routes[kind] = DOWN;
}

export function throttled(): FakeResponseInit {
	return { status: 429, body: {} };
}

export function musicBrainzDown(): RateLimitError {
	return new RateLimitError('musicbrainz: HTTP 503 from https://musicbrainz.org/ws/2/url', {
		provider: 'musicbrainz',
		status: 503,
		url: 'https://musicbrainz.org/ws/2/url',
	});
}

export function wikidataRelation(qid: string): MusicBrainzArtistUrlRelation {
	return { type: 'wikidata', url: `https://www.wikidata.org/wiki/${qid}`, ended: false };
}

export interface FakeMusicBrainz extends MusicBrainzClient {
	/** The URL list of every lookup, in order. */
	lookups: string[][];
	/** The artist id of every relations read, in order. */
	relationReads: string[];
	/** The options of every lookup and relations read, in order. */
	readOptions: (MusicBrainzReadOptions | undefined)[];
	/** What a URL lookup answers; throw to make it fail. Default: no artist. */
	onLookup: (urls: readonly string[]) => string[];
	/** What a relations read answers. Default: no relations. */
	onRelations: (mbid: string) => MusicBrainzArtistUrlRelation[] | null;
}

/** An injected MusicBrainz client: the real one paces its turns by the second. */
export function fakeMusicBrainz(): FakeMusicBrainz {
	const client: FakeMusicBrainz = {
		lookups: [],
		relationReads: [],
		readOptions: [],
		onLookup: () => [],
		onRelations: () => [],
		findArtistIdsByUrls: async (urls, options) => {
			client.lookups.push([...urls]);
			client.readOptions.push(options);
			return client.onLookup(urls);
		},
		getArtistUrlRelations: async (mbid, options) => {
			client.relationReads.push(mbid);
			client.readOptions.push(options);
			return client.onRelations(mbid);
		},
	};
	return client;
}

export interface RecordingCache extends Cache {
	/** Every key a fetcher's value was stored under, in order. */
	written: string[];
}

export function recordingCache(options?: MemoryCacheOptions): RecordingCache {
	const inner = createMemoryCache(options);
	const written: string[] = [];
	return {
		written,
		wrap<T>(key: string, ttlMs: number, fetcher: () => Promise<T>, wrapOptions?: CacheWrapOptions<T>) {
			return inner.wrap(
				key,
				ttlMs,
				async () => {
					const value = await fetcher();
					written.push(key);
					return value;
				},
				wrapOptions,
			);
		},
		peek: (key) => inner.peek(key),
		clear: (prefixes) => inner.clear(prefixes),
	};
}

export interface World {
	bridge: IdentityBridge;
	/** The bridge's cache. */
	cache: RecordingCache;
	/** The Wikidata client's cache (the same instance unless `wikidataCache: false`). */
	routes: Routes;
	musicbrainz: FakeMusicBrainz;
	/** The kind of every Wikidata request sent, in order. */
	sent: string[];
	/** `Date.now()` when each request of `sent` went out. */
	sentAt: number[];
	/** The decoded parameters of every Wikidata request sent, in order. */
	params: URLSearchParams[];
	/** Every read the bridge asked of the Wikidata client (method and options), in order,
	 *  also those its cache answered. */
	wikidataReads: { method: string; options: unknown }[];
	warnings: string[];
	/** How many requests of a kind (prefix) were sent. */
	count(prefix: string): number;
	/** Keys written so far that start with `prefix`. */
	writtenKeys(prefix: string): string[];
}

export interface WorldOptions {
	bridge?: Partial<IdentityBridgeConfig>;
	/** `false`: the bridge gets no MusicBrainz client. */
	musicbrainz?: false;
	/** `false`: the Wikidata client stores nothing, so every read reaches the fake network. */
	wikidataCache?: false;
	wikidataTtl?: Partial<WikidataTtlConfig>;
	cache?: RecordingCache;
}

/**
 * A bridge over the real Wikidata and Wikimedia clients (pacing out of the way), a fetch answered from
 * `routes`, and an injected MusicBrainz client. An unrouted claims read answers "no such
 * statement"; any other unrouted request answers HTTP 500, so a test never passes on a
 * request it did not expect.
 */
export function createWorld(routes: Routes, options: WorldOptions = {}): World {
	const sent: string[] = [];
	const sentAt: number[] = [];
	const params: URLSearchParams[] = [];
	const warnings: string[] = [];
	const cache = options.cache ?? recordingCache();
	const musicbrainz = fakeMusicBrainz();

	const wikimedia = createWikimediaClient({
		userAgent: TEST_USER_AGENT,
		limits: { minIntervalMs: 0, requestsPerSecond: 1_000 },
		slowRequest: false,
		throttle: { baseDelayMs: 1, maxDelayMs: 1 },
		fetch: async (url) => {
			const query = new URL(url).searchParams;
			const kind = kindOf(query);
			sent.push(kind);
			sentAt.push(Date.now());
			params.push(query);
			const route = routes[kind];
			if (route === undefined) {
				if (kind.startsWith('claims:')) return fakeResponse(claims(query.get('property') ?? ''));
				return fakeResponse({ status: 500, body: { unrouted: kind } });
			}
			if (!Array.isArray(route)) return fakeResponse(route);
			const next = route.length > 1 ? route.shift() : route[0];
			return fakeResponse(next ?? { status: 500, body: { unrouted: kind } });
		},
	});
	const wikidataReads: { method: string; options: unknown }[] = [];
	const client = createWikidataClient({
		wikimedia,
		cache: options.wikidataCache === false ? false : cache,
		ttl: options.wikidataTtl,
	});
	// Every method takes its options last.
	const wikidata = new Proxy(client, {
		get(target, property, receiver) {
			const value: unknown = Reflect.get(target, property, receiver);
			if (typeof value !== 'function') return value;
			return (...args: unknown[]) => {
				wikidataReads.push({ method: String(property), options: args[args.length - 1] });
				return (value as (...given: unknown[]) => unknown)(...args);
			};
		},
	});
	const bridge = createIdentityBridge({
		wikidata,
		musicBrainz: options.musicbrainz === false ? undefined : musicbrainz,
		cache,
		logger: { debug: () => {}, warn: (message) => warnings.push(message) },
		...options.bridge,
	});

	return {
		bridge,
		cache,
		routes,
		musicbrainz,
		sent,
		sentAt,
		params,
		wikidataReads,
		warnings,
		count: (prefix) => sent.filter((kind) => kind.startsWith(prefix)).length,
		writtenKeys: (prefix) => cache.written.filter((key) => key.startsWith(prefix)),
	};
}

/** The Wikidata client stores nothing, so every read of a later call reaches the fake network and
 *  the routes decide which of them fail; the bridge's cache keeps its entries for a year. The
 *  date is driven. */
export function agedWorld(routes: Routes, bridge: Partial<IdentityBridgeConfig> = {}): World {
	vi.useFakeTimers({ toFake: ['Date'] });
	return createWorld(routes, {
		wikidataCache: false,
		cache: recordingCache({ maxStaleMs: 365 * DAY_MS }),
		bridge,
	});
}

/** Bridge and Wikidata client on ONE cache that keeps copies for a year, with lifetimes of an
 *  hour: the setup in which a cache's own fallback would answer a failed read from an old copy.
 *  The date is driven. */
export function shortLivedWorld(
	routes: Routes,
	bridge: Partial<IdentityBridgeConfig> & { ttl?: IdentityBridgeConfig['ttl'] } = {},
): World {
	vi.useFakeTimers({ toFake: ['Date'] });
	return createWorld(routes, {
		cache: recordingCache({ maxStaleMs: 365 * DAY_MS }),
		wikidataTtl: { readsMs: HOUR_MS },
		bridge: { ...bridge, ttl: { linksMs: HOUR_MS, ...bridge.ttl } },
	});
}

/**
 * Settles `work` while driven timers run: the clock moves in 10 ms steps until it settles, so a
 * test never sits out a real pause (the sitelinks retry waits 400 ms). Installs driven timers
 * for every timer, keeping a driven date where one is set. Fails when `work` is still pending
 * after `limitMs` of driven time.
 */
export async function driven<T>(work: () => Promise<T>, limitMs = 5_000): Promise<T> {
	vi.useFakeTimers();
	const outcome = settle(work());
	let settled = false;
	void outcome.then(() => {
		settled = true;
	});
	await tick(0);
	for (let elapsed = 0; !settled && elapsed < limitMs; elapsed += 10) await tick(10);
	if (!settled) throw new Error(`still pending after ${limitMs} ms of driven time`);
	const result = await outcome;
	if (!result.ok) throw result.error;
	return result.value;
}
