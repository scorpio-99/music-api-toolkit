import { describe, expect, it } from 'vitest';
import { entities, sitelinksOf } from '../wikidata/helpers';
import {
	APPLE_ID,
	MBID_A,
	Q1,
	Q2,
	Q3,
	claimValues,
	createWorld,
	errorBody,
	missingEntity,
	searchCandidates,
	searchHit,
	searchNone,
	sitelinks,
} from './fixtures';

const SEARCH = `search:P2850=${APPLE_ID}`;
const DB_ERROR = 'internal_api_error_DBQueryError';

describe('resolveArtistLinks with a known item id', () => {
	it('uses it without the search while it yields an article', async () => {
		const world = createWorld({ [`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }) });
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, {
			knownQid: Q1,
			musicBrainz: 'when-unbridged',
		});
		expect(result).toMatchObject({
			status: 'found',
			links: { wikidataQid: Q1, matchedBy: 'known-qid', titles: { en: 'Example Artist' } },
		});
		expect(result.correctedQid).toBeUndefined();
		expect(world.count('search:')).toBe(0);
		expect(world.musicbrainz.lookups).toEqual([]);
	});

	it('re-resolves a deleted item and names the replacement', async () => {
		const world = createWorld({
			[`sitelinks:${Q1}`]: missingEntity(Q1),
			[SEARCH]: searchHit(Q2, 4),
			[`sitelinks:${Q2}`]: sitelinks(Q2, { en: 'Example Artist' }),
		});
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1 });
		expect(result).toMatchObject({
			status: 'found',
			correctedQid: Q2,
			links: { wikidataQid: Q2, matchedBy: 'apple-id' },
		});
	});

	it('names the target of a merged item as the replacement', async () => {
		const world = createWorld({
			[`sitelinks:${Q1}`]: entities({
				[Q2]: { redirects: { from: Q1, to: Q2 }, ...sitelinksOf({ enwiki: 'Example Artist' }) },
			}),
		});
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1 });
		expect(result).toMatchObject({ status: 'found', correctedQid: Q2, links: { wikidataQid: Q2 } });
		expect(world.count('search:')).toBe(0);
	});

	it('does not name a correction when the routes find the same item', async () => {
		const world = createWorld({
			[`sitelinks:${Q1}`]: [
				errorBody(DB_ERROR),
				errorBody(DB_ERROR),
				sitelinks(Q1, { en: 'Example Artist' }),
			],
			[SEARCH]: searchHit(Q1, 4),
		});
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1 });
		expect(result).toMatchObject({ status: 'found', links: { wikidataQid: Q1 } });
		expect(result.correctedQid).toBeUndefined();
	});

	it('never names a name match as the replacement', async () => {
		const world = createWorld({
			[`sitelinks:${Q1}`]: missingEntity(Q1),
			[SEARCH]: searchNone(),
			'names:Example Artist': searchCandidates({ id: Q3, label: 'Example Artist' }),
			[`claims:${Q3}:P434`]: claimValues('P434', MBID_A),
			[`sitelinks:${Q3}`]: sitelinks(Q3, { en: 'Example Artist' }),
		});
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, {
			knownQid: Q1,
			allowNameMatch: true,
			artistName: 'Example Artist',
		});
		expect(result).toMatchObject({
			status: 'found',
			links: { wikidataQid: Q3, matchedBy: 'name', mbid: null },
		});
		expect(result.correctedQid).toBeUndefined();
	});

	it('answers with the known item when it has no article and the routes answer "none"', async () => {
		const world = createWorld({
			[`sitelinks:${Q1}`]: sitelinks(Q1, { hu: 'Example Artist (HU)' }),
			[`claims:${Q1}:P434`]: claimValues('P434', MBID_A),
			[SEARCH]: searchNone(),
		});
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1 });
		expect(result).toMatchObject({
			status: 'found',
			partial: false,
			links: { wikidataQid: Q1, mbid: MBID_A, titles: {}, matchedBy: 'known-qid' },
		});
		expect(world.count('search:')).toBe(1);
	});

	it('answers "none" for a deleted known item when the routes answer "none"', async () => {
		const world = createWorld({ [`sitelinks:${Q1}`]: missingEntity(Q1), [SEARCH]: searchNone() });
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1 })).resolves.toMatchObject({
			status: 'none',
			links: { wikidataQid: null },
		});
	});

	it('answers "failed" when the known item has no article and the routes did not answer', async () => {
		const world = createWorld({
			[`sitelinks:${Q1}`]: sitelinks(Q1, {}),
			[SEARCH]: errorBody(DB_ERROR),
		});
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1 })).resolves.toMatchObject({
			status: 'failed',
			links: { wikidataQid: null },
		});
	});

	it('answers "failed" when the known item did not answer and the routes answer "none"', async () => {
		const world = createWorld({ [`sitelinks:${Q1}`]: errorBody(DB_ERROR), [SEARCH]: searchNone() });
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1 });
		expect(result).toMatchObject({ status: 'failed', links: { wikidataQid: null } });
		expect(result.error).toBeInstanceOf(Error);
	});

	it.each(['not-a-qid', 'Q0', 'P434', '', null])('ignores the invalid value %j', async (knownQid) => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 4),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { knownQid });
		expect(result).toMatchObject({ status: 'found', links: { wikidataQid: Q1, matchedBy: 'apple-id' } });
		expect(result.correctedQid).toBeUndefined();
		expect(world.sent[0]).toBe(SEARCH);
		expect(world.count('sitelinks:')).toBe(1);
	});
});
