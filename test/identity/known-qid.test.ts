import { afterEach, describe, expect, it, vi } from 'vitest';
import { RateLimitError } from '../../src/core/index';
import { entities, sitelinksOf } from '../wikidata/helpers';
import {
	APPLE_ID,
	BY_NAME,
	DB_ERROR,
	MBID_A,
	MBID_B,
	Q1,
	Q2,
	Q3,
	SEARCH,
	claimValues,
	createWorld,
	driven,
	errorBody,
	matchable,
	missingEntity,
	musicBrainzDown,
	searchCandidates,
	searchHit,
	searchNone,
	sitelinks,
} from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

describe('resolveArtistLinks with a known item id', () => {
	it('uses it without the search while it yields an article', async () => {
		const world = createWorld({ [`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }) });
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, {
			knownQid: Q1,
			musicBrainzMode: 'when-unbridged',
		});
		expect(result).toMatchObject({
			status: 'found',
			links: { qid: Q1, matchedBy: 'known-qid', titles: { en: 'Example Artist' } },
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
			links: { qid: Q2, matchedBy: 'apple-id' },
		});
	});

	it('names the target of a merged item as the replacement', async () => {
		const world = createWorld({
			[`sitelinks:${Q1}`]: entities({
				[Q2]: { redirects: { from: Q1, to: Q2 }, ...sitelinksOf({ enwiki: 'Example Artist' }) },
			}),
		});
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1 });
		expect(result).toMatchObject({ status: 'found', correctedQid: Q2, links: { qid: Q2 } });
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
		const result = await driven(() => world.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1 }));
		expect(result).toMatchObject({ status: 'found', links: { qid: Q1 } });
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
			links: { qid: Q3, matchedBy: 'name', mbid: null },
		});
		expect(result.correctedQid).toBeUndefined();
	});

	it.each([
		['with another MusicBrainz id', claimValues('P434', MBID_B)],
		['without a MusicBrainz id', claimValues('P434')],
	])('keeps a known item %s that has no article: no guess by name replaces it', async (_what, p434) => {
		const world = createWorld(
			matchable({
				[`sitelinks:${Q3}`]: sitelinks(Q3, { hu: 'Example Artist (HU)' }),
				[`claims:${Q3}:P434`]: p434,
			}),
		);
		// A match stored by a call without `knownQid` does not answer this one either.
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			links: { qid: Q1, matchedBy: 'name' },
		});
		for (const musicBrainzMode of ['off', 'when-unbridged', 'when-unbridged-or-no-mbid'] as const) {
			await expect(
				world.bridge.resolveArtistLinks(APPLE_ID, { ...BY_NAME, knownQid: Q3, musicBrainzMode }),
			).resolves.toMatchObject({
				status: 'found',
				links: { qid: Q3, titles: {}, matchedBy: 'known-qid' },
			});
		}
		expect(world.count('names:')).toBe(1);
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
			links: { qid: Q1, mbid: MBID_A, titles: {}, matchedBy: 'known-qid' },
		});
		expect(world.count('search:')).toBe(1);
	});

	it('answers "none" for a deleted known item when the routes answer "none"', async () => {
		const world = createWorld({ [`sitelinks:${Q1}`]: missingEntity(Q1), [SEARCH]: searchNone() });
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1 })).resolves.toMatchObject({
			status: 'none',
			links: { qid: null },
		});
	});

	it('answers "failed" when the known item has no article and the routes did not answer', async () => {
		const world = createWorld({
			[`sitelinks:${Q1}`]: sitelinks(Q1, {}),
			[SEARCH]: errorBody(DB_ERROR),
		});
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1 })).resolves.toMatchObject({
			status: 'failed',
			links: { qid: null },
		});
	});

	it('answers "failed" when the known item did not answer and the routes answer "none"', async () => {
		const world = createWorld({ [`sitelinks:${Q1}`]: errorBody(DB_ERROR), [SEARCH]: searchNone() });
		const result = await driven(() => world.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1 }));
		expect(result).toMatchObject({ status: 'failed', links: { qid: null } });
		expect(result.error).toBeInstanceOf(Error);
	});

	it.each(['not-a-qid', 'Q0', 'P434', '', null])('ignores the invalid value %j', async (knownQid) => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 4),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { knownQid });
		expect(result).toMatchObject({ status: 'found', links: { qid: Q1, matchedBy: 'apple-id' } });
		expect(result.correctedQid).toBeUndefined();
		expect(world.sent[0]).toBe(SEARCH);
		expect(world.count('sitelinks:')).toBe(1);
	});
});

describe('a known item id in the mode that asks MusicBrainz for a missing MBID', () => {
	const OPTIONS = { knownQid: Q1, musicBrainzMode: 'when-unbridged-or-no-mbid' } as const;

	it('still gets the MBID of an item without a P434, through the one cached lookup', async () => {
		const world = createWorld({ [`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }) });
		world.musicbrainz.onLookup = () => [MBID_A];
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, OPTIONS)).resolves.toMatchObject({
			status: 'found',
			partial: false,
			links: {
				qid: Q1,
				mbid: MBID_A,
				matchedBy: 'known-qid',
				titles: { en: 'Example Artist' },
			},
		});
		await world.bridge.resolveArtistLinks(APPLE_ID, OPTIONS);
		expect(world.musicbrainz.lookups).toHaveLength(1);
		expect(world.count('search:')).toBe(0);

		// The other mode does not ask for it.
		const other = createWorld({ [`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }) });
		await other.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1, musicBrainzMode: 'when-unbridged' });
		expect(other.musicbrainz.lookups).toEqual([]);
	});

	it('keeps the titles and answers partial when MusicBrainz is down', async () => {
		const world = createWorld({ [`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }) });
		world.musicbrainz.onLookup = () => {
			throw musicBrainzDown();
		};
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, OPTIONS);
		expect(result).toMatchObject({
			status: 'found',
			partial: true,
			links: { qid: Q1, mbid: null, titles: { en: 'Example Artist' } },
		});
		expect(result.error).toBeInstanceOf(RateLimitError);
	});

	it('keeps the MBID the Apple id led to when the known item has no article and nothing replaces it', async () => {
		const world = createWorld({
			[`sitelinks:${Q1}`]: sitelinks(Q1, {}),
			[SEARCH]: searchNone(),
			[`search:P434=${MBID_A}`]: searchNone(),
		});
		world.musicbrainz.onLookup = () => [MBID_A];
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { knownQid: Q1, musicBrainzMode: 'when-unbridged' }),
		).resolves.toMatchObject({ status: 'found', links: { qid: Q1, mbid: MBID_A } });
	});
});
