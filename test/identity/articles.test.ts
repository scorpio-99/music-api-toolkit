import { describe, expect, it } from 'vitest';
import { RateLimitError } from '../../src/core/index';
import {
	APPLE_ID,
	MBID_A,
	Q1,
	Q2,
	SEARCH,
	claimValues,
	createWorld,
	rejectionOf,
	searchHit,
	searchNone,
	sitelinks,
	throttled,
	wikidataRelation,
	type Routes,
} from './fixtures';

describe('getArticleTitles', () => {
	it('costs 1 to 4 requests cold, by what the item has, and none warm', async () => {
		const withHome = { en: 'Example Artist', de: 'Example Artist (Band)' };
		const cases: [
			string,
			Parameters<typeof createWorld>[0],
			Parameters<typeof createWorld>[1],
			number,
		][] = [
			['no item', { [SEARCH]: searchNone() }, {}, 1],
			['an item without any sitelink', { [SEARCH]: searchHit(Q1, 0) }, {}, 1],
			[
				'articles in the languages only',
				{ [SEARCH]: searchHit(Q1, 3), [`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }) },
				{},
				2,
			],
			[
				'an article in a table edition outside the languages, P495 answers',
				{
					[SEARCH]: searchHit(Q1, 3),
					[`sitelinks:${Q1}`]: sitelinks(Q1, withHome),
					[`claims:${Q1}:P495`]: claimValues('P495', { id: 'Q183' }),
				},
				{},
				3,
			],
			[
				'the same, P495 empty',
				{ [SEARCH]: searchHit(Q1, 3), [`sitelinks:${Q1}`]: sitelinks(Q1, withHome) },
				{},
				4,
			],
			[
				'the same without a table',
				{ [SEARCH]: searchHit(Q1, 3), [`sitelinks:${Q1}`]: sitelinks(Q1, withHome) },
				{ bridge: { homeWikiByCountry: false } },
				2,
			],
		];
		for (const [name, routes, options, cost] of cases) {
			const world = createWorld(routes, options);
			await world.bridge.getArticleTitles(APPLE_ID);
			expect(world.sent, name).toHaveLength(cost);
			await world.bridge.getArticleTitles(APPLE_ID);
			expect(world.sent, `${name}, warm`).toHaveLength(cost);
		}
		// A stored item id saves the search.
		const known = createWorld({ [`sitelinks:${Q1}`]: sitelinks(Q1, withHome) });
		await known.bridge.getArticleTitles(APPLE_ID, { knownQid: Q1 });
		expect(known.sent).toEqual([`sitelinks:${Q1}`, `claims:${Q1}:P495`, `claims:${Q1}:P27`]);
	});

	it('costs the search plus one sitelinks read for an artist with articles in the languages only', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 3),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toEqual({
			qid: Q1,
			titles: { en: 'Example Artist' },
			homeLanguage: null,
		});
		expect(world.sent).toEqual([SEARCH, `sitelinks:${Q1}`]);

		await world.bridge.getArticleTitles(APPLE_ID);
		expect(world.sent).toHaveLength(2);
		expect(world.musicbrainz.lookups).toHaveLength(0);
	});

	it('adds the home edition from the origin claim, citizenship as the fallback', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 12),
			[`sitelinks:${Q1}`]: sitelinks(Q1, {
				en: 'Example Artist',
				ko: 'Example Artist (KO)',
				fr: 'Exemple',
			}),
			[`claims:${Q1}:P27`]: claimValues('P27', { id: 'Q884' }),
		});
		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toEqual({
			qid: Q1,
			titles: { en: 'Example Artist', ko: 'Example Artist (KO)' },
			homeLanguage: 'ko',
		});
		expect(world.sent).toEqual([SEARCH, `sitelinks:${Q1}`, `claims:${Q1}:P495`, `claims:${Q1}:P27`]);
	});

	it('does not report a home edition that is one of the languages', async () => {
		const world = createWorld(
			{
				[SEARCH]: searchHit(Q1, 12),
				[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist', ja: 'Example Artist (JA)' }),
				[`claims:${Q1}:P495`]: claimValues('P495', { id: 'Q30' }),
			},
			{ bridge: { languages: ['en', 'de'] } },
		);
		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toEqual({
			qid: Q1,
			titles: { en: 'Example Artist' },
			homeLanguage: null,
		});
	});

	it('answers null after one request for an item without any sitelink', async () => {
		const world = createWorld({ [SEARCH]: searchHit(Q1, 0) });
		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toBeNull();
		expect(world.sent).toEqual([SEARCH]);
	});

	it('answers null for an item without an article in the configured editions', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 2),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { fr: 'Exemple' }),
			[`claims:${Q1}:P495`]: claimValues('P495', { id: 'Q17' }),
		});
		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toBeNull();
	});

	it('rejects on a throttle and stores nothing; a finished miss is stored', async () => {
		const world = createWorld({ [SEARCH]: [throttled(), searchNone()] });
		expect(await rejectionOf(world.bridge.getArticleTitles(APPLE_ID))).toBeInstanceOf(RateLimitError);
		expect(world.cache.written).toEqual([]);

		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toBeNull();
		expect(world.cache.written).toEqual([`wikidata:ext:v1:P2850:${APPLE_ID}`]);
		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toBeNull();
		expect(world.count('search:')).toBe(2);
	});

	it('rejects when the sitelinks read fails', async () => {
		const world = createWorld({ [SEARCH]: searchHit(Q1, 3), [`sitelinks:${Q1}`]: throttled() });
		expect(await rejectionOf(world.bridge.getArticleTitles(APPLE_ID))).toBeInstanceOf(RateLimitError);
	});

	it('skips the search for a known item id', async () => {
		const world = createWorld({ [`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }) });
		await expect(world.bridge.getArticleTitles(APPLE_ID, { knownQid: Q1 })).resolves.toMatchObject({
			qid: Q1,
		});
		expect(world.sent).toEqual([`sitelinks:${Q1}`]);
	});

	it('uses the item a MusicBrainz-enabled resolve stored, without a MusicBrainz request', async () => {
		const world = createWorld({
			[SEARCH]: searchNone(),
			[`sitelinks:${Q2}`]: sitelinks(Q2, { en: 'Example Artist' }),
		});
		world.musicbrainz.onLookup = () => [MBID_A];
		world.musicbrainz.onRelations = () => [wikidataRelation(Q2)];

		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toBeNull();
		await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		expect(world.musicbrainz.lookups).toHaveLength(1);

		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toEqual({
			qid: Q2,
			titles: { en: 'Example Artist' },
			homeLanguage: null,
		});
		expect(world.musicbrainz.lookups).toHaveLength(1);
		expect(world.musicbrainz.relationReads).toHaveLength(1);
	});

	it('never reads the origin claim without a home table', async () => {
		const world = createWorld(
			{
				[SEARCH]: searchHit(Q1, 12),
				[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist', ko: 'Example Artist (KO)' }),
			},
			{ bridge: { homeWikiByCountry: false } },
		);
		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toEqual({
			qid: Q1,
			titles: { en: 'Example Artist' },
			homeLanguage: null,
		});
		expect(world.count('claims:')).toBe(0);
		expect(world.params[1]?.get('sitefilter')).toBe('enwiki');
	});

	it('rejects an id that is not all digits without a request', async () => {
		const world = createWorld({});
		expect(await rejectionOf(world.bridge.getArticleTitles('12 OR 1'))).toBeInstanceOf(TypeError);
		expect(await rejectionOf(world.bridge.findEntityByAppleId('abc'))).toBeInstanceOf(TypeError);
		expect(world.sent).toEqual([]);
	});
});

describe('findEntityByAppleId', () => {
	it('answers the item and its sitelink count from one cached search', async () => {
		const world = createWorld({ [SEARCH]: searchHit(Q1, 42) });
		await expect(world.bridge.findEntityByAppleId(Number(APPLE_ID))).resolves.toEqual({
			qid: Q1,
			sitelinkCount: 42,
		});
		await world.bridge.findEntityByAppleId(APPLE_ID);
		expect(world.sent).toEqual([SEARCH]);
	});
});

describe('the article titles of an item already held', () => {
	const routes = (): Routes => ({ [`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }) });

	it('getEntityArticleTitles needs no Apple id: one sitelinks read, no search', async () => {
		const { bridge, sent } = createWorld(routes());
		expect(await bridge.getEntityArticleTitles(Q1)).toEqual({
			qid: Q1,
			titles: { en: 'Example Artist' },
			homeLanguage: null,
		});
		expect(sent).toEqual([`sitelinks:${Q1}`]);
	});

	it('getArticleTitles answers the same with an Apple id next to the item', async () => {
		const { bridge, sent } = createWorld(routes());
		const withId = await bridge.getArticleTitles(APPLE_ID, { knownQid: Q1 });
		expect(withId).toEqual(await bridge.getEntityArticleTitles(Q1));
		expect(sent).toEqual([`sitelinks:${Q1}`]);
	});

	it('rejects with TypeError, before any request, without an Apple id or an item id', async () => {
		const { bridge, sent } = createWorld(routes());
		for (const options of [undefined, {}, { knownQid: null }, { knownQid: Q1 }]) {
			expect(
				await rejectionOf(bridge.getArticleTitles(null as never, options as never)),
			).toBeInstanceOf(TypeError);
		}
		for (const qid of [null, '', 'not-an-item', 'Q', 42]) {
			expect(await rejectionOf(bridge.getEntityArticleTitles(qid as never))).toBeInstanceOf(TypeError);
		}
		// An id that is given is still checked, item or not.
		expect(await rejectionOf(bridge.getArticleTitles('abc', { knownQid: Q1 }))).toBeInstanceOf(TypeError);
		expect(sent).toEqual([]);
	});
});
