import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IdentityArtistLinks } from '../../src/identity/index';
import {
	APPLE_ID,
	DAY_MS,
	HOUR_MS,
	MBID_A,
	MBID_B,
	OTHER_APPLE_ID,
	Q1,
	Q2,
	claimValues,
	claims,
	createWorld,
	errorBody,
	musicBrainzDown,
	rankedClaim,
	searchCandidates,
	searchHit,
	searchNone,
	sitelinks,
	type NameCandidate,
	type Routes,
	type World,
} from './fixtures';

const SEARCH = `search:P2850=${APPLE_ID}`;
const NAME = 'Example Artist';
const NAMES = `names:${NAME}`;
const DB_ERROR = 'internal_api_error_DBQueryError';
const BY_NAME = { allowNameMatch: true, artistName: NAME } as const;

/** An artist no identifier reaches, and one item that carries the exact name and an MBID. */
function matchable(extra: Routes = {}): Routes {
	return {
		[SEARCH]: searchNone(),
		[NAMES]: searchCandidates({ id: Q1, label: NAME }),
		[`claims:${Q1}:P434`]: claimValues('P434', MBID_A),
		[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist (band)' }),
		...extra,
	};
}

async function storedLinks(world: World, prefix: string): Promise<(IdentityArtistLinks | null)[]> {
	const keys = [...new Set(world.writtenKeys(prefix))];
	return Promise.all(
		keys.map(async (key) => (await world.cache.peek<IdentityArtistLinks | null>(key))?.value ?? null),
	);
}

afterEach(() => {
	vi.useRealTimers();
});

describe('the name match is opt-in', () => {
	it('is off by default: no name search, the identifier answer stands', async () => {
		const world = createWorld(matchable());
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, { artistName: NAME })).resolves.toMatchObject({
			status: 'none',
			links: { wikidataQid: null },
		});
		await world.bridge.resolveArtistLinks(APPLE_ID, { artistName: NAME, allowNameMatch: false });
		expect(world.count('names:')).toBe(0);
	});

	it('stays closed without a usable name', async () => {
		const world = createWorld(matchable());
		const names: unknown[] = [
			undefined,
			null,
			'   ',
			async () => '  ',
			async () => null,
			async () => {
				throw new Error('the catalogue did not answer');
			},
		];
		for (const artistName of names) {
			await expect(
				world.bridge.resolveArtistLinks(APPLE_ID, {
					allowNameMatch: true,
					artistName: artistName as string,
				}),
			).resolves.toMatchObject({ status: 'none' });
		}
		expect(world.count('names:')).toBe(0);
	});

	it('calls a name thunk only when the route opens', async () => {
		const artistName = vi.fn(async () => NAME);
		const bridged = createWorld({
			[SEARCH]: searchHit(Q1, 3),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: NAME }),
		});
		await bridged.bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName });
		expect(artistName).not.toHaveBeenCalled();

		const unbridged = createWorld(matchable());
		await expect(
			unbridged.bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName }),
		).resolves.toMatchObject({ status: 'found', links: { matchedBy: 'name' } });
		expect(artistName).toHaveBeenCalledTimes(1);
	});

	it.each(['when-unbridged', 'when-unbridged-or-no-mbid'] as const)(
		'calls a name thunk at most once per call in %s, and only as that mode allows for an artist the search names',
		async (musicBrainz) => {
			const artistName = vi.fn(async () => NAME);
			const options = { allowNameMatch: true, artistName, musicBrainz };

			const unbridged = createWorld(matchable());
			await expect(unbridged.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
				links: { matchedBy: 'name' },
			});
			expect(artistName).toHaveBeenCalledTimes(1);
			// The stored match is looked up by the name and then answers: one read again.
			await unbridged.bridge.resolveArtistLinks(APPLE_ID, options);
			expect(artistName).toHaveBeenCalledTimes(2);

			artistName.mockClear();
			const bridged = createWorld({
				[SEARCH]: searchHit(Q1, 3),
				[`sitelinks:${Q1}`]: sitelinks(Q1, { en: NAME }),
			});
			await expect(bridged.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
				links: { wikidataQid: Q1, matchedBy: 'apple-id' },
			});
			// 'when-unbridged' looks for a stored match only once the search answered "no item";
			// 'when-unbridged-or-no-mbid' looks before the search, so the name is read once.
			expect(artistName).toHaveBeenCalledTimes(musicBrainz === 'when-unbridged' ? 0 : 1);
			expect(bridged.count('names:')).toBe(0);
		},
	);

	it('stays closed when the Apple id search failed, and does not ask that search again', async () => {
		const world = createWorld(matchable({ [SEARCH]: errorBody(DB_ERROR) }));
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { ...BY_NAME, musicBrainz: 'when-unbridged' }),
		).resolves.toMatchObject({ status: 'failed' });
		expect(world.count('names:')).toBe(0);
		expect(world.count('search:P2850')).toBe(1);

		const wikidataOnly = createWorld(matchable({ [SEARCH]: errorBody(DB_ERROR) }));
		await expect(wikidataOnly.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'failed',
		});
		expect(wikidataOnly.count('names:')).toBe(0);
		expect(wikidataOnly.count('search:P2850')).toBe(1);
	});

	it('stays closed when an identifier route found the item', async () => {
		const world = createWorld(matchable({ [`sitelinks:${Q2}`]: sitelinks(Q2, { en: NAME }) }));
		world.musicbrainz.onLookup = () => [MBID_B];
		world.musicbrainz.onRelations = () => [
			{ type: 'wikidata', url: `https://www.wikidata.org/wiki/${Q2}`, ended: false },
		];
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { ...BY_NAME, musicBrainz: 'when-unbridged' }),
		).resolves.toMatchObject({
			status: 'found',
			links: { wikidataQid: Q2, matchedBy: 'musicbrainz', mbid: MBID_B },
		});
		expect(world.count('names:')).toBe(0);
	});
});

describe('the guard', () => {
	it('accepts the one exact-name item with a MusicBrainz id, marked and without an MBID', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const world = createWorld(
			matchable({
				[NAMES]: searchCandidates(
					{ id: Q1, label: NAME },
					{ id: Q2, label: 'Example Artist (album)' },
					{ id: 'P434', label: NAME },
				),
				[`claims:${Q1}:P571`]: claimValues('P571', { time: '+1998-04-04T00:00:00Z' }),
			}),
			{ bridge: { languages: ['en', 'de'] } },
		);
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		expect(result).toEqual({
			status: 'found',
			partial: false,
			links: {
				wikidataQid: Q1,
				mbid: null,
				activeSince: 1998,
				origin: null,
				titles: { en: 'Example Artist (band)' },
				homeLanguage: null,
				matchedBy: 'name',
			},
		});
		expect(result.correctedQid).toBeUndefined();
		// An inexact label is never read.
		expect(world.count(`claims:${Q2}:`)).toBe(0);
		// The search runs in the first language, for items, with the small limit.
		const search = world.params.find((query) => query.get('action') === 'wbsearchentities');
		expect(search?.get('language')).toBe('en');
		expect(search?.get('type')).toBe('item');
		expect(search?.get('limit')).toBe('7');

		// Its own key; the identifier key holds what the identifier route said.
		expect(await storedLinks(world, 'identity:name:')).toMatchObject([
			{ wikidataQid: Q1, matchedBy: 'name' },
		]);
		expect(await storedLinks(world, 'identity:links')).toMatchObject([
			{ wikidataQid: null, matchedBy: null },
		]);

		// It lives for 24 hours, not for the lifetime of an identifier result.
		vi.setSystemTime(Date.now() + 23 * HOUR_MS);
		await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		expect(world.count('names:')).toBe(1);
		vi.setSystemTime(Date.now() + 2 * HOUR_MS);
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			links: { matchedBy: 'name' },
		});
		expect(world.count('names:')).toBe(2);
	});

	it.each<[string, string, NameCandidate]>([
		['case', 'EXAMPLE artist', { id: Q1, label: 'Example Artist' }],
		['diacritics', 'Example Artist', { id: Q1, label: 'Exämple Ártist' }],
		['outer whitespace', '  Example Artist ', { id: Q1, label: 'Example Artist' }],
		[
			'an alias',
			'Example Artist',
			{ id: Q1, label: 'Somebody Else', aliases: ['The Others', 'example artist'] },
		],
		['the matched text', 'Example Artist', { id: Q1, label: 'Somebody Else', match: 'Example Artist' }],
	])('matches %s', async (_what, artistName, candidate) => {
		const world = createWorld(
			matchable({
				[NAMES]: searchCandidates(candidate),
				[`names:${artistName.trim()}`]: searchCandidates(candidate),
			}),
		);
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName }),
		).resolves.toMatchObject({
			status: 'found',
			links: { wikidataQid: Q1, matchedBy: 'name', mbid: null },
		});
	});

	it.each<[string, Routes]>([
		[
			'two namesakes with a MusicBrainz id',
			{
				[NAMES]: searchCandidates({ id: Q1, label: NAME }, { id: Q2, label: NAME }),
				[`claims:${Q2}:P434`]: claimValues('P434', MBID_B),
			},
		],
		[
			'six exact namesakes',
			{
				[NAMES]: searchCandidates(
					...[Q1, 'Q9000011', 'Q9000012', 'Q9000013', 'Q9000014', 'Q9000015'].map((id) => ({
						id,
						label: NAME,
					})),
				),
			},
		],
		[
			'an item that carries another Apple id',
			{ [`claims:${Q1}:P2850`]: claimValues('P2850', OTHER_APPLE_ID) },
		],
		[
			'labels that only resemble the name',
			{
				[NAMES]: searchCandidates(
					{ id: Q1, label: 'Example Artists' },
					{ id: Q2, label: 'Example Artist (band)' },
					{ id: 'Q9000011', label: 'Exampl Artist', aliases: ['The Example Artist'] },
				),
				[`claims:${Q2}:P434`]: claimValues('P434', MBID_B),
			},
		],
		['an exact name without a MusicBrainz id', { [`claims:${Q1}:P434`]: claims('P434') }],
		[
			'an exact name whose only MusicBrainz id is deprecated',
			{ [`claims:${Q1}:P434`]: claims('P434', rankedClaim(MBID_A, 'deprecated')) },
		],
		['no candidate at all', { [NAMES]: searchCandidates() }],
	])('rejects %s', async (_what, routes) => {
		const world = createWorld(matchable(routes));
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'none',
			partial: false,
			links: { wikidataQid: null, matchedBy: null },
		});
		expect(world.count('names:')).toBe(1);
		expect(world.count('sitelinks:')).toBe(0);
		// The verdict is stored: the guard is not asked again within its lifetime.
		expect(await storedLinks(world, 'identity:name:')).toEqual([null]);
		await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		expect(world.count('names:')).toBe(1);
	});

	it('reads no claim at all when the name is too common', async () => {
		const world = createWorld(
			matchable({
				[NAMES]: searchCandidates(
					...[Q1, 'Q9000011', 'Q9000012', 'Q9000013', 'Q9000014', 'Q9000015'].map((id) => ({
						id,
						label: NAME,
					})),
				),
			}),
		);
		await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		expect(world.count('claims:')).toBe(0);
	});

	it('accepts an item whose Apple ids include the requested one', async () => {
		const world = createWorld(
			matchable({ [`claims:${Q1}:P2850`]: claimValues('P2850', OTHER_APPLE_ID, APPLE_ID) }),
		);
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'found',
			links: { wikidataQid: Q1, matchedBy: 'name' },
		});
	});

	it('never carries the item MBID, whichever mode asks', async () => {
		const world = createWorld(matchable());
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, {
			...BY_NAME,
			musicBrainz: 'when-unbridged-or-no-mbid',
		});
		expect(result.links).toMatchObject({ wikidataQid: Q1, matchedBy: 'name', mbid: null });
		expect(world.musicbrainz.lookups).toHaveLength(1);
	});
});

describe('what the name match answers and stores', () => {
	it.each<[string, Routes]>([
		['the name search', { [NAMES]: errorBody(DB_ERROR) }],
		['the name search (no result list)', { [NAMES]: { body: { success: 1 } } }],
		['a MusicBrainz id read', { [`claims:${Q1}:P434`]: errorBody(DB_ERROR) }],
		['the Apple id read', { [`claims:${Q1}:P2850`]: errorBody(DB_ERROR) }],
	])('answers "failed" and stores no verdict when %s did not answer', async (_what, routes) => {
		const world = createWorld(matchable(routes));
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		expect(result).toMatchObject({ status: 'failed', links: { wikidataQid: null } });
		expect(result.error).toBeInstanceOf(Error);
		expect(world.writtenKeys('identity:name:')).toEqual([]);
		expect(world.warnings.join('\n')).toContain('www.wikidata.org');
	});

	it('answers "failed" when MusicBrainz is down and no name matches, "none" when it answered none', async () => {
		const down = createWorld(matchable({ [NAMES]: searchCandidates() }));
		down.musicbrainz.onLookup = () => {
			throw musicBrainzDown();
		};
		await expect(
			down.bridge.resolveArtistLinks(APPLE_ID, { ...BY_NAME, musicBrainz: 'when-unbridged' }),
		).resolves.toMatchObject({ status: 'failed' });
		expect(down.count('names:')).toBe(1);

		const answered = createWorld(matchable({ [NAMES]: searchCandidates() }));
		await expect(
			answered.bridge.resolveArtistLinks(APPLE_ID, { ...BY_NAME, musicBrainz: 'when-unbridged' }),
		).resolves.toMatchObject({ status: 'none' });
		expect(answered.musicbrainz.lookups).toHaveLength(1);
	});

	it('answers with the name match when MusicBrainz is down', async () => {
		const world = createWorld(matchable());
		world.musicbrainz.onLookup = () => {
			throw musicBrainzDown();
		};
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { ...BY_NAME, musicBrainz: 'when-unbridged' }),
		).resolves.toMatchObject({
			status: 'found',
			partial: false,
			links: { wikidataQid: Q1, matchedBy: 'name' },
		});
	});

	it('never hands a stored name match to a call without the option', async () => {
		const world = createWorld(matchable());
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'found',
		});
		const requests = world.sent.length;

		for (const options of [{}, { artistName: NAME }, { musicBrainz: 'when-unbridged' } as const]) {
			await expect(world.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
				status: 'none',
				links: { wikidataQid: null, matchedBy: null },
			});
		}
		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toBeNull();
		expect(world.sent).toHaveLength(requests);
		expect(world.count('names:')).toBe(1);
	});

	it('returns a name match whose optional read failed without storing it', async () => {
		const world = createWorld(
			matchable({
				[`claims:${Q1}:P571`]: [
					errorBody(DB_ERROR),
					claimValues('P571', { time: '+1998-01-01T00:00:00Z' }),
				],
			}),
		);
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		expect(result).toMatchObject({
			status: 'found',
			partial: true,
			links: { wikidataQid: Q1, matchedBy: 'name', mbid: null, activeSince: null },
		});
		expect(world.writtenKeys('identity:name:')).toEqual([]);

		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			partial: false,
			links: { activeSince: 1998 },
		});
		expect(world.writtenKeys('identity:name:')).toHaveLength(1);
	});
});

describe('the name match and MusicBrainz', () => {
	const OPTIONS = { ...BY_NAME, musicBrainz: 'when-unbridged' } as const;

	it.each(['when-unbridged', 'when-unbridged-or-no-mbid'] as const)(
		'does not ask MusicBrainz while a name match is fresh, and asks it first again once it expired (%s)',
		async (musicBrainz) => {
			vi.useFakeTimers({ toFake: ['Date'] });
			const world = createWorld(matchable());
			world.musicbrainz.onLookup = () => {
				throw musicBrainzDown();
			};
			const options = { ...BY_NAME, musicBrainz };

			await expect(world.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
				links: { matchedBy: 'name' },
			});
			expect(world.musicbrainz.lookups).toHaveLength(1);

			vi.setSystemTime(Date.now() + HOUR_MS);
			await expect(world.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
				links: { matchedBy: 'name' },
			});
			expect(world.musicbrainz.lookups).toHaveLength(1);

			// A call without the name match is not affected by the stored guess.
			await expect(world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainz })).resolves.toMatchObject({
				status: 'failed',
			});
			expect(world.musicbrainz.lookups).toHaveLength(2);

			vi.setSystemTime(Date.now() + DAY_MS);
			await expect(world.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
				links: { matchedBy: 'name' },
			});
			expect(world.musicbrainz.lookups).toHaveLength(3);
		},
	);

	it('lets an identifier replace the guess once MusicBrainz answers', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const world = createWorld(matchable({ [`sitelinks:${Q2}`]: sitelinks(Q2, { en: NAME }) }));
		world.musicbrainz.onLookup = () => {
			throw musicBrainzDown();
		};
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, OPTIONS)).resolves.toMatchObject({
			links: { wikidataQid: Q1, matchedBy: 'name' },
		});

		world.musicbrainz.onLookup = () => [MBID_B];
		world.musicbrainz.onRelations = () => [
			{ type: 'wikidata', url: `https://www.wikidata.org/wiki/${Q2}`, ended: false },
		];
		vi.setSystemTime(Date.now() + 25 * HOUR_MS);
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, OPTIONS)).resolves.toMatchObject({
			status: 'found',
			links: { wikidataQid: Q2, matchedBy: 'musicbrainz', mbid: MBID_B },
		});
	});

	it('does not let a stored "no acceptable item" verdict suppress MusicBrainz', async () => {
		const world = createWorld(matchable({ [NAMES]: searchCandidates() }));
		world.musicbrainz.onLookup = () => {
			throw musicBrainzDown();
		};
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, OPTIONS)).resolves.toMatchObject({
			status: 'failed',
		});
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, OPTIONS)).resolves.toMatchObject({
			status: 'failed',
		});
		expect(world.musicbrainz.lookups).toHaveLength(2);
		expect(world.count('names:')).toBe(1);
	});
});
