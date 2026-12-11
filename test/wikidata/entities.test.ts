import { describe, expect, it } from 'vitest';
import { ConfigError, ParseError, createMemoryCache } from '../../src/core/internal';
import { createWikidataClient, isWikidataQid } from '../../src/wikidata/index';
import { editionOfSiteId, siteIdOfEdition } from '../../src/wikimedia/editions';
import { labelKey, sitelinksKey } from '../../src/wikidata/keys';
import { createHarness, entities, errorBody, labelsOf, rejectionOf, sitelinksOf } from './helpers';

/** Answers every asked id with one English article. */
function answerAll(params: URLSearchParams) {
	const ids = (params.get('ids') ?? '').split('|');
	return entities(Object.fromEntries(ids.map((qid) => [qid, sitelinksOf({ enwiki: `Title of ${qid}` })])));
}

describe('ids', () => {
	it('recognises item ids', () => {
		expect(isWikidataQid('Q42')).toBe(true);
		for (const value of ['Q0', 'Q042', 'q42', 'Q42 ', 'P42', 'Q4|Q5', '', 42, null, undefined]) {
			expect(isWikidataQid(value)).toBe(false);
		}
	});

	it('maps site ids to edition subdomains and back', () => {
		expect(editionOfSiteId('enwiki')).toBe('en');
		expect(editionOfSiteId('zh_min_nanwiki')).toBe('zh-min-nan');
		expect(editionOfSiteId('be_x_oldwiki')).toBe('be-tarask');
		expect(siteIdOfEdition('zh-min-nan')).toBe('zh_min_nanwiki');
		expect(siteIdOfEdition('be-tarask')).toBe('be_x_oldwiki');
		expect(siteIdOfEdition('be-x-old')).toBe('be_x_oldwiki');
		expect(siteIdOfEdition('nb')).toBe('nowiki');
		expect(siteIdOfEdition('no')).toBe('nowiki');
		expect(editionOfSiteId('nowiki')).toBe('no');
		expect(editionOfSiteId('be_taraskwiki')).toBe('be-tarask');
		for (const site of [
			'commonswiki',
			'specieswiki',
			'metawiki',
			'wikidatawiki',
			'sourceswiki',
			'enwikiquote',
			'dewikinews',
			'enwikivoyage',
		]) {
			expect(editionOfSiteId(site)).toBeNull();
		}
	});
});

describe('getSitelinks', () => {
	it('reads `nb` and `be-x-old` as the editions they name and keys the titles by subdomain', async () => {
		const harness = createHarness(() =>
			entities({ Q9000001: sitelinksOf({ nowiki: 'Norsk tittel', be_x_oldwiki: 'Прыклад' }) }),
		);
		const answer = await harness.wikidata.getSitelinks(['Q9000001'], { languages: ['nb', 'be-x-old'] });
		expect(harness.requests[0]?.get('sitefilter')).toBe('be_x_oldwiki|nowiki');
		expect(answer.Q9000001?.titles).toEqual({ no: 'Norsk tittel', 'be-tarask': 'Прыклад' });
		// One edition under either code: the same entry, no second request.
		await harness.wikidata.getSitelinks(['Q9000001'], { languages: ['no', 'be-tarask'] });
		expect(harness.requests).toHaveLength(1);
	});

	it('keeps language Wikipedias only', async () => {
		const harness = createHarness(() =>
			entities({
				Q9000001: sitelinksOf({
					enwiki: 'Example Artist',
					jawiki: 'エグザンプル',
					be_x_oldwiki: 'Прыклад',
					zh_min_nanwiki: 'Example Artist (band)',
					commonswiki: 'Category:Example Artist',
					enwikiquote: 'Example Artist',
					dewikinews: 'Example Artist',
				}),
			}),
		);
		expect(await harness.wikidata.getSitelinks(['Q9000001'], { languages: 'all' })).toEqual({
			Q9000001: {
				qid: 'Q9000001',
				titles: {
					en: 'Example Artist',
					ja: 'エグザンプル',
					'be-tarask': 'Прыклад',
					'zh-min-nan': 'Example Artist (band)',
				},
			},
		});
	});

	it('sends the requested editions as the site filter, and none for "all"', async () => {
		const harness = createHarness(answerAll);
		await harness.wikidata.getSitelinks(['Q9000001'], { languages: ['en', 'zh-min-nan', 'de', 'en'] });
		expect(harness.requests[0]?.get('action')).toBe('wbgetentities');
		expect(harness.requests[0]?.get('props')).toBe('sitelinks');
		expect(harness.requests[0]?.get('sitefilter')).toBe('dewiki|enwiki|zh_min_nanwiki');

		await harness.wikidata.getSitelinks(['Q9000001'], { languages: 'all' });
		expect(harness.requests[1]?.has('sitefilter')).toBe(false);
	});

	it('drops an edition that was not asked for, even when the answer carries it', async () => {
		const harness = createHarness(() =>
			entities({
				Q9000001: sitelinksOf({ enwiki: 'Example Artist', frwiki: 'Example Artist (groupe)' }),
			}),
		);
		const result = await harness.wikidata.getSitelinks(['Q9000001'], { languages: ['en'] });
		expect(result.Q9000001?.titles).toEqual({ en: 'Example Artist' });
	});

	it('answers an item without articles with empty titles', async () => {
		const harness = createHarness(() => entities({ Q9000001: { sitelinks: [] } }));
		expect(await harness.wikidata.getSitelinks(['Q9000001'], { languages: ['en'] })).toEqual({
			Q9000001: { qid: 'Q9000001', titles: {} },
		});
	});

	it('stores a missing item as a miss', async () => {
		const cache = createMemoryCache();
		const harness = createHarness(() => entities({ Q9000001: null }), { cache });
		expect(await harness.wikidata.getSitelinks(['Q9000001'], { languages: ['en'] })).toEqual({
			Q9000001: null,
		});
		expect(await cache.peek(sitelinksKey('enwiki', 'Q9000001'))).toMatchObject({ value: null });
		await harness.wikidata.getSitelinks(['Q9000001'], { languages: ['en'] });
		expect(harness.requests).toHaveLength(1);
	});

	it('throws for an answer without the item, and for an error body, and stores nothing', async () => {
		const cache = createMemoryCache();
		const answers = [
			entities({ Q9000002: sitelinksOf({ enwiki: 'Someone Else' }) }),
			errorBody('internal_api_error'),
		];
		const harness = createHarness((_params, index) => answers[index] ?? { body: {} }, { cache });

		expect(
			await rejectionOf(harness.wikidata.getSitelinks(['Q9000001'], { languages: ['en'] })),
		).toBeInstanceOf(ParseError);
		await rejectionOf(harness.wikidata.getSitelinks(['Q9000001'], { languages: ['en'] }));
		expect(
			await rejectionOf(harness.wikidata.getSitelinks(['Q9000001'], { languages: ['en'] })),
		).toBeInstanceOf(ParseError);
		expect(await cache.peek(sitelinksKey('enwiki', 'Q9000001'))).toBeNull();
		expect(harness.requests).toHaveLength(3);
	});

	it('sends 120 ids as chunks of 50, 50 and 20, and never asks for a stored id again', async () => {
		const harness = createHarness(answerAll);
		const ids = Array.from({ length: 120 }, (_, n) => `Q${9000001 + n}`);
		const result = await harness.wikidata.getSitelinks(ids, { languages: ['en'] });

		expect(harness.requests.map((params) => (params.get('ids') ?? '').split('|').length)).toEqual([
			50, 50, 20,
		]);
		expect(harness.requests[0]?.get('ids')?.startsWith('Q9000001|Q9000002|')).toBe(true);
		expect(Object.keys(result)).toHaveLength(120);
		expect(result.Q9000120?.titles.en).toBe('Title of Q9000120');

		await harness.wikidata.getSitelinks([...ids, 'Q9999999', 'Q9000001'], { languages: ['en'] });
		expect(harness.requests).toHaveLength(4);
		expect(harness.requests[3]?.get('ids')).toBe('Q9999999');

		// Another language list is another answer.
		await harness.wikidata.getSitelinks(['Q9000001'], { languages: ['en', 'de'] });
		expect(harness.requests).toHaveLength(5);
	});

	it('shares one request between concurrent callers for the same items', async () => {
		const harness = createHarness(answerAll);
		await Promise.all([
			harness.wikidata.getSitelinks(['Q9000001', 'Q9000002'], { languages: ['en'] }),
			harness.wikidata.getSitelinks(['Q9000001', 'Q9000002'], { languages: ['en'] }),
		]);
		expect(harness.requests).toHaveLength(1);
	});

	it('answers a redirected item under the asked id and names the target', async () => {
		const harness = createHarness(() => ({
			body: {
				entities: {
					Q9000002: {
						id: 'Q9000002',
						redirects: { from: 'Q9000001', to: 'Q9000002' },
						...sitelinksOf({ enwiki: 'Example Artist' }),
					},
				},
			},
		}));
		expect(await harness.wikidata.getSitelinks(['Q9000001'], { languages: ['en'] })).toEqual({
			Q9000001: { qid: 'Q9000002', titles: { en: 'Example Artist' } },
		});
	});

	it('rejects malformed ids and languages without a request, and answers an empty list', async () => {
		const harness = createHarness(answerAll);
		expect(
			await rejectionOf(harness.wikidata.getSitelinks(['Q1|Q2'], { languages: 'all' })),
		).toBeInstanceOf(TypeError);
		expect(
			await rejectionOf(harness.wikidata.getSitelinks(['Q1'], { languages: ['en|de'] })),
		).toBeInstanceOf(TypeError);
		expect(await rejectionOf(harness.wikidata.getSitelinks(['Q1'], { languages: [] }))).toBeInstanceOf(
			TypeError,
		);
		expect(await harness.wikidata.getSitelinks([], { languages: 'all' })).toEqual({});
		expect(harness.requests).toHaveLength(0);
	});
});

describe('getLabels', () => {
	it('takes the first configured language, then the multilingual label, else null', async () => {
		const cache = createMemoryCache();
		const harness = createHarness(
			() =>
				entities({
					Q9000001: labelsOf({ de: 'Beispielmusik', en: 'example music', mul: 'Example' }),
					Q9000002: labelsOf({ de: 'Beispielrock' }),
					Q9000003: labelsOf({ mul: 'Examplecore' }),
					Q9000004: labelsOf({}),
					Q9000005: null,
				}),
			{ cache },
		);
		const ids = ['Q9000001', 'Q9000002', 'Q9000003', 'Q9000004', 'Q9000005'];
		expect(await harness.wikidata.getLabels(ids, { languages: ['en', 'de'] })).toEqual({
			Q9000001: 'example music',
			Q9000002: 'Beispielrock',
			Q9000003: 'Examplecore',
			Q9000004: null,
			Q9000005: null,
		});
		expect(harness.requests[0]?.get('props')).toBe('labels');
		expect(harness.requests[0]?.get('languages')).toBe('en|de|mul');
		expect(await cache.peek(labelKey(['en', 'de', 'mul'], 'Q9000004'))).toMatchObject({ value: null });

		await harness.wikidata.getLabels(ids, { languages: ['en', 'de'] });
		expect(harness.requests).toHaveLength(1);
		// The order of the languages decides the label, so it is part of the entry.
		expect((await harness.wikidata.getLabels(['Q9000001'], { languages: ['de', 'en'] })).Q9000001).toBe(
			'Beispielmusik',
		);
		expect(harness.requests).toHaveLength(2);
	});

	it('throws for an answer that does not mention an asked item', async () => {
		const harness = createHarness(() => entities({ Q9000001: labelsOf({ en: 'example music' }) }));
		expect(
			await rejectionOf(harness.wikidata.getLabels(['Q9000001', 'Q9000002'], { languages: ['en'] })),
		).toBeInstanceOf(ParseError);
	});
});

describe('createWikidataClient', () => {
	it('requires the Wikimedia client and a usable lifetime', () => {
		expect(() => createWikidataClient({} as never)).toThrow(ConfigError);
		const harness = createHarness(() => ({ body: {} }));
		expect(harness.wikidata).toBeDefined();
		const wikimedia = { action: async () => ({}) as never, getJson: async () => null };
		for (const readsMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, null, '7']) {
			expect(() => createWikidataClient({ wikimedia, ttl: { readsMs: readsMs as never } })).toThrow(
				ConfigError,
			);
		}
		expect(() => createWikidataClient({ wikimedia, ttl: { readsMs: 0, maxStaleMs: 0 } })).not.toThrow();
		expect(() => createWikidataClient({ wikimedia, ttl: { readsMs: undefined } })).not.toThrow();
	});

	it('fetches every read and stores nothing with ttl.readsMs 0', async () => {
		const harness = createHarness(answerAll, { ttl: { readsMs: 0 } });
		const read = () => harness.wikidata.getSitelinks(['Q9000001'], { languages: ['en'] });
		await expect(read()).resolves.toEqual({
			Q9000001: { qid: 'Q9000001', titles: { en: 'Title of Q9000001' } },
		});
		await read();
		expect(harness.requests).toHaveLength(2);
		expect(await harness.cache.peek(sitelinksKey('enwiki', 'Q9000001'))).toBeNull();
	});
});

describe('per-id reads and the cache', () => {
	it('counts a stored answer read through a batch as a use, so the cache keeps what is read', async () => {
		const cache = createMemoryCache({ maxEntries: 3 });
		const harness = createHarness(answerAll, { cache });
		const read = (qid: string) => harness.wikidata.getSitelinks([qid], { languages: ['en'] });
		await read('Q9000001');
		await read('Q9000002');
		await read('Q9000003');
		// Answered from the cache, and now the most recently used of the three.
		await read('Q9000001');
		expect(harness.requests).toHaveLength(3);
		await read('Q9000004');
		await read('Q9000001');
		expect(harness.requests).toHaveLength(4);
	});

	it('asks for the missing ids in the order given, however the cache answers', async () => {
		const memory = createMemoryCache();
		let delay = 50;
		const cache = {
			wrap: memory.wrap,
			clear: memory.clear,
			// Later peeks answer first.
			peek: async <T>(key: string) => {
				const wait = (delay -= 10);
				await new Promise<void>((resolve) => setTimeout(resolve, wait));
				return memory.peek<T>(key);
			},
		};
		const harness = createHarness(answerAll, { cache });
		await harness.wikidata.getSitelinks(['Q9000002', 'Q9000004'], { languages: ['en'] });
		delay = 50;
		const answer = await harness.wikidata.getSitelinks(
			['Q9000001', 'Q9000002', 'Q9000003', 'Q9000004', 'Q9000005'],
			{ languages: ['en'] },
		);
		expect(harness.requests[1]?.get('ids')).toBe('Q9000001|Q9000003|Q9000005');
		expect(Object.keys(answer)).toHaveLength(5);
	});

	it('looks up a large batch without a cost that grows with its square', async () => {
		const harness = createHarness(answerAll);
		const ids = Array.from({ length: 2_000 }, (_, index) => `Q${9_000_001 + index}`);
		const started = performance.now();
		const answer = await harness.wikidata.getSitelinks(ids, { languages: ['en'] });
		expect(Object.keys(answer)).toHaveLength(2_000);
		expect(harness.requests).toHaveLength(40);
		// Loose: a slow machine must not fail it; a quadratic step over 2 000 ids would show.
		expect(performance.now() - started).toBeLessThan(5_000);
	});
});

describe('edition and language codes', () => {
	it('take the one edition-code form, at most 20 characters', async () => {
		const harness = createHarness(answerAll);
		const twenty = `a${'-b'.repeat(9)}c`;
		expect(twenty).toHaveLength(20);
		await expect(
			harness.wikidata.getLabels(['Q9000001'], { languages: [twenty] }),
		).resolves.toBeDefined();
		for (const language of [`${twenty}d`, 'EN', 'en_GB', '-en', '']) {
			expect(
				await rejectionOf(harness.wikidata.getLabels(['Q9000001'], { languages: [language] })),
				language,
			).toBeInstanceOf(TypeError);
		}
	});
});
