import { describe, expect, it } from 'vitest';
import { ConfigError, type Cache } from '../../src/core/internal';
import { createWikidataClient } from '../../src/wikidata/index';
import { sitelinksKey } from '../../src/wikidata/keys';
import {
	createWikimediaClient,
	wikipediaEditionLanguage,
	wikipediaEditionSubdomain,
} from '../../src/wikimedia/index';
import { fakeResponse } from '../core/helpers';
import {
	TEST_USER_AGENT,
	claims,
	createHarness,
	entities,
	labelsOf,
	rankedClaim,
	rejectionOf,
	searchHit,
	sitelinksOf,
} from './helpers';

const Q = 'Q9000001';

/** Answers every asked id with one English article. */
function sitelinksForEvery(params: URLSearchParams) {
	const ids = (params.get('ids') ?? '').split('|');
	return entities(Object.fromEntries(ids.map((qid) => [qid, sitelinksOf({ enwiki: `Title of ${qid}` })])));
}

function answerEverything(params: URLSearchParams) {
	switch (params.get('action')) {
		case 'query':
			return searchHit(Q, 3);
		case 'wbgetclaims':
			return claims(params.get('property') ?? 'P136', rankedClaim({ id: 'Q9000002' }));
		default: {
			const ids = (params.get('ids') ?? '').split('|');
			return entities(
				Object.fromEntries(
					ids.map((qid) => [
						qid,
						{ ...sitelinksOf({ enwiki: `Title ${qid}` }), ...labelsOf({ en: `L ${qid}` }) },
					]),
				),
			);
		}
	}
}

describe('results of cached reads', () => {
	it('are deep-frozen and shared: a caller that writes to one cannot change what the next caller gets', async () => {
		const { wikidata } = createHarness(answerEverything);
		const reads: [string, () => Promise<unknown>][] = [
			['getClaims', () => wikidata.getClaims(Q, 'P136')],
			['getGenres', () => wikidata.getGenres(Q, { languages: ['en'] })],
			['getSitelinks', () => wikidata.getSitelinks([Q], { languages: ['en'] })],
			['getLabels', () => wikidata.getLabels([Q], { languages: ['en'] })],
			['findEntityByExternalId', () => wikidata.findEntityByExternalId('P2850', '1000000001')],
		];
		for (const [name, read] of reads) {
			const first = (await read()) as Record<string, unknown>;
			const before = JSON.stringify(first);
			expect(Object.isFrozen(first), name).toBe(true);
			// Strict-mode code (every module here) throws on a write to a frozen object.
			expect(() => {
				first['added'] = 1;
			}, name).toThrow(TypeError);
			const nested = Object.values(first).find((value) => typeof value === 'object' && value !== null);
			if (nested !== undefined) expect(Object.isFrozen(nested), name).toBe(true);
			expect(JSON.stringify(await read()), name).toBe(before);
		}
		// One stored object for every caller of a single-key read.
		expect(await wikidata.getClaims(Q, 'P136')).toBe(await wikidata.getClaims(Q, 'P136'));
		const sitelinks = await wikidata.getSitelinks([Q], { languages: ['en'] });
		expect(Object.isFrozen(sitelinks[Q]?.titles)).toBe(true);
	});

	it('are frozen when an injected cache hands out a copy of its own', async () => {
		const store = new Map<string, string>();
		// A cache that keeps JSON and parses it on every read, as a persistent store does.
		const jsonCache: Cache = {
			async wrap<T>(key: string, _ttlMs: number, fetcher: () => Promise<T>): Promise<T> {
				const kept = store.get(key);
				if (kept !== undefined) return JSON.parse(kept) as T;
				const value = await fetcher();
				store.set(key, JSON.stringify(value));
				return value;
			},
			async peek() {
				return null;
			},
			clear() {
				store.clear();
			},
		};
		const { wikidata } = createHarness(answerEverything, { cache: jsonCache });
		await wikidata.getClaims(Q, 'P136');
		const copy = await wikidata.getClaims(Q, 'P136');
		expect(Object.isFrozen(copy)).toBe(true);
		expect(Object.isFrozen(copy[0])).toBe(true);
	});
});

describe('createWikidataClient', () => {
	it('requires the Wikimedia client and a usable lifetime', () => {
		expect(() => createWikidataClient({} as never)).toThrow(ConfigError);
		expect(() => createWikidataClient({ wikimedia: {} } as never)).toThrow(
			'wikidata: `wikimedia` is required',
		);
		const wikimedia = { action: async () => ({}) as never, getJson: async () => null };
		for (const readsMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, null, '7']) {
			expect(() => createWikidataClient({ wikimedia, ttl: { readsMs: readsMs as never } })).toThrow(
				ConfigError,
			);
		}
		expect(() => createWikidataClient({ wikimedia, ttl: { readsMs: 0, maxStaleMs: 0 } })).not.toThrow();
		expect(() => createWikidataClient({ wikimedia, ttl: { readsMs: undefined } })).not.toThrow();
	});

	it('refuses an option it does not read and a ttl that is no object, naming them', () => {
		const wikimedia = { action: async () => ({}) as never, getJson: async () => null };
		expect(() => createWikidataClient({ wikimedia, ttl: 5 } as never)).toThrow('`ttl`');
		expect(() => createWikidataClient({ wikimedia, cacheTtl: 5 } as never)).toThrow('`cacheTtl`');
		expect(() => createWikidataClient({ wikimedia, ttl: { reads: 5 } } as never)).toThrow('`ttl.reads`');
	});

	it('fetches every read and stores nothing with ttl.readsMs 0', async () => {
		const harness = createHarness(sitelinksForEvery, { ttl: { readsMs: 0 } });
		const read = () => harness.wikidata.getSitelinks(['Q9000001'], { languages: ['en'] });
		await expect(read()).resolves.toEqual({
			Q9000001: { qid: 'Q9000001', titles: { en: 'Title of Q9000001' } },
		});
		await read();
		expect(harness.requests).toHaveLength(2);
		expect(await harness.cache.peek(sitelinksKey('enwiki', 'Q9000001'))).toBeNull();
	});
});

describe('createWikidataClient configuration', () => {
	const wikimedia = createWikimediaClient({
		userAgent: TEST_USER_AGENT,
		fetch: async () => fakeResponse({}),
	});

	it('refuses a cache that is no cache at once, naming the provider', () => {
		for (const cache of [true, null, {}, { wrap: () => undefined }, 'memory', []]) {
			let error: unknown;
			try {
				createWikidataClient({ wikimedia, cache: cache as never });
			} catch (caught) {
				error = caught;
			}
			expect(error, JSON.stringify(cache)).toBeInstanceOf(ConfigError);
			expect((error as ConfigError).provider).toBe('wikidata');
			expect((error as ConfigError).message).toMatch(/^wikidata: `cache` must be a cache/);
		}
	});

	it('refuses null and a string for a TTL instead of taking the default', () => {
		for (const ttl of [{ readsMs: null }, { maxStaleMs: null }, { readsMs: '5' }, { maxStaleMs: '5' }]) {
			expect(() => createWikidataClient({ wikimedia, ttl: ttl as never }), JSON.stringify(ttl)).toThrow(
				ConfigError,
			);
		}
	});

	it('refuses a null limit instead of taking the default', async () => {
		const { wikidata, requests } = createHarness(answerEverything);
		expect(
			await rejectionOf(wikidata.getGenres(Q, { languages: ['en'], limit: null as never })),
		).toBeInstanceOf(RangeError);
		expect(
			await rejectionOf(wikidata.searchEntities('x', { language: 'en', limit: null as never })),
		).toBeInstanceOf(RangeError);
		expect(requests).toHaveLength(0);
	});
});

describe('keys from provider data and from callers', () => {
	it('a language code named like an Object member finds no inherited value', async () => {
		const { wikidata } = createHarness(() =>
			entities({ [Q]: { ...labelsOf({ en: 'English' }), ...sitelinksOf({ constructorwiki: 'Odd' }) } }),
		);
		// No own `constructor` label: the inherited `Object.prototype.constructor` is not one.
		expect(await wikidata.getLabels([Q], { languages: ['constructor'] })).toEqual({ [Q]: null });
		const sitelinks = await wikidata.getSitelinks([Q], { languages: 'all' });
		const titles = sitelinks[Q]?.titles ?? {};
		expect(Object.getPrototypeOf(titles)).toBe(Object.prototype);
		expect(Object.keys(titles)).toEqual(['constructor']);
		expect(titles.constructor).toBe('Odd');
	});
});

describe('edition names', () => {
	it('reads the editions whose subdomain is a deprecated language code with their content language', () => {
		expect(wikipediaEditionLanguage('als')).toBe('gsw');
		expect(wikipediaEditionLanguage('bh')).toBe('bho');
		expect(wikipediaEditionSubdomain('als')).toBe('als');
		expect(wikipediaEditionLanguage('de')).toBe('de');
	});
});
