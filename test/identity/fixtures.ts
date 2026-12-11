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
import type {
	MusicBrainzArtistUrlRelation,
	MusicBrainzClient,
	MusicBrainzReadOptions,
} from '../../src/musicbrainz/index';
import { createWikidataClient, type WikidataTtlConfig } from '../../src/wikidata/index';
import { createWikimediaClient } from '../../src/wikimedia/index';
import type { FakeResponseInit } from '../core/helpers';
import { fakeResponse } from '../core/helpers';
import { claims, entities, rankedClaim, sitelinksOf } from '../wikidata/helpers';

export { claims, errorBody, labelsOf, rankedClaim, searchHit, searchNone } from '../wikidata/helpers';

export const APPLE_ID = '1000000001';
export const OTHER_APPLE_ID = '1000000099';
export const Q1 = 'Q9000001';
export const Q2 = 'Q9000002';
export const Q3 = 'Q9000003';
export const MBID_A = '00000000-0000-4000-8000-00000000000a';
export const MBID_B = '00000000-0000-4000-8000-00000000000b';

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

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
	aliases?: string[];
	match?: string;
}

export function searchCandidates(...candidates: NameCandidate[]): FakeResponseInit {
	return {
		body: {
			search: candidates.map((candidate) => ({
				id: candidate.id,
				label: candidate.label,
				aliases: candidate.aliases,
				match: { type: 'label', language: 'en', text: candidate.match ?? candidate.label },
			})),
			success: 1,
		},
	};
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
	const params: URLSearchParams[] = [];
	const warnings: string[] = [];
	const cache = options.cache ?? recordingCache();
	const musicbrainz = fakeMusicBrainz();

	const wikimedia = createWikimediaClient({
		userAgent: 'example-app/1.0 (https://example.org/contact)',
		limits: { minIntervalMs: 0, requestsPerSecond: 1_000 },
		slowRequest: false,
		throttle: { baseDelayMs: 1, maxDelayMs: 1 },
		fetch: async (url) => {
			const query = new URL(url).searchParams;
			const kind = kindOf(query);
			sent.push(kind);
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
		params,
		wikidataReads,
		warnings,
		count: (prefix) => sent.filter((kind) => kind.startsWith(prefix)).length,
		writtenKeys: (prefix) => cache.written.filter((key) => key.startsWith(prefix)),
	};
}

export async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error('expected a rejection');
}
