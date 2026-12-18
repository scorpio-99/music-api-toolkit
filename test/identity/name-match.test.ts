import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IdentityArtistLinks } from '../../src/identity/index';
import {
	APPLE_ID,
	BY_NAME,
	DB_ERROR,
	DOWN,
	HOUR_MS,
	MBID_A,
	MBID_B,
	NAME,
	NAMES,
	OTHER_APPLE_ID,
	Q1,
	Q2,
	SEARCH,
	claimValues,
	claims,
	createWorld,
	driven,
	errorBody,
	matchable,
	musicBrainzDown,
	rankedClaim,
	searchCandidates,
	searchHit,
	searchNone,
	sitelinks,
	wikidataRelation,
	type NameCandidate,
	type Routes,
	type World,
} from './fixtures';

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
			links: { qid: null },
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
		async (musicBrainzMode) => {
			const artistName = vi.fn(async () => NAME);
			const options = { allowNameMatch: true, artistName, musicBrainzMode };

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
				links: { qid: Q1, matchedBy: 'apple-id' },
			});
			// 'when-unbridged' looks for a stored match only once the search answered "no item";
			// 'when-unbridged-or-no-mbid' looks before the search, so the name is read once.
			expect(artistName).toHaveBeenCalledTimes(musicBrainzMode === 'when-unbridged' ? 0 : 1);
			expect(bridged.count('names:')).toBe(0);
		},
	);

	it('stays closed when the Apple id search failed, and does not ask that search again', async () => {
		const world = createWorld(matchable({ [SEARCH]: errorBody(DB_ERROR) }));
		// Nor is a stored match looked up: the name, which may cost its caller a request, is
		// not read.
		const artistName = vi.fn(async () => NAME);
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, {
				allowNameMatch: true,
				artistName,
				musicBrainzMode: 'when-unbridged',
			}),
		).resolves.toMatchObject({ status: 'failed' });
		expect(artistName).not.toHaveBeenCalled();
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
			world.bridge.resolveArtistLinks(APPLE_ID, { ...BY_NAME, musicBrainzMode: 'when-unbridged' }),
		).resolves.toMatchObject({
			status: 'found',
			links: { qid: Q2, matchedBy: 'musicbrainz', mbid: MBID_B },
		});
		expect(world.count('names:')).toBe(0);
	});
});

describe('the name route stays closed', () => {
	it.each(['when-unbridged', 'when-unbridged-or-no-mbid'] as const)(
		'to a %s call with the name but without allowNameMatch, while a match is stored',
		async (musicBrainzMode) => {
			const world = createWorld(matchable());
			await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
				links: { matchedBy: 'name' },
			});
			for (const allowNameMatch of [undefined, false]) {
				const result = await world.bridge.resolveArtistLinks(APPLE_ID, {
					artistName: NAME,
					allowNameMatch,
					musicBrainzMode,
				});
				expect(result.links.matchedBy).toBeNull();
			}
		},
	);

	it('when the Apple id search of a cached resolve cannot be read again', async () => {
		const world = createWorld(matchable(), { wikidataCache: false });
		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'none' });
		world.routes[SEARCH] = errorBody(DB_ERROR);
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'none',
			links: { matchedBy: null },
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
			{ bridge: { languages: ['de', 'en'] } },
		);
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		expect(result).toEqual({
			status: 'found',
			partial: false,
			links: {
				qid: Q1,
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
		expect(search?.get('language')).toBe('de');
		expect(search?.get('type')).toBe('item');
		expect(search?.get('limit')).toBe('7');

		// Its own key; the identifier key holds what the identifier route said.
		expect(await storedLinks(world, 'identity:name:')).toMatchObject([{ qid: Q1, matchedBy: 'name' }]);
		expect(await storedLinks(world, 'identity:links')).toMatchObject([{ qid: null, matchedBy: null }]);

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
		['an alias', 'Example Artist', { id: Q1, label: 'Somebody Else', alias: 'example artist' }],
		[
			'the label in another language',
			'Example Artist',
			{ id: Q1, label: 'Somebody Else', otherLabel: 'Example Artist' },
		],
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
			links: { qid: Q1, matchedBy: 'name', mbid: null },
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
					{ id: 'Q9000011', label: 'Exampl Artist', alias: 'The Example Artist' },
				),
				// Only one look-alike is an act: a match on part of the name would accept it.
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
			links: { qid: null, matchedBy: null },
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
			links: { qid: Q1, matchedBy: 'name' },
		});
	});

	it("reads the act's MusicBrainz id once, for the guard, and not again for the result", async () => {
		const world = createWorld(matchable(), { wikidataCache: false });
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'found',
			links: { qid: Q1, matchedBy: 'name', mbid: null },
		});
		expect(world.count(`claims:${Q1}:P434`)).toBe(1);
	});

	it('never carries the item MBID, whichever mode asks', async () => {
		const world = createWorld(matchable());
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, {
			...BY_NAME,
			musicBrainzMode: 'when-unbridged-or-no-mbid',
		});
		expect(result.links).toMatchObject({ qid: Q1, matchedBy: 'name', mbid: null });
		expect(world.musicbrainz.lookups).toHaveLength(1);
	});
});

describe('the name guard counts and compares', () => {
	it('reads five exact namesakes and accepts the one act among them', async () => {
		const others = ['Q9000011', 'Q9000012', 'Q9000013', 'Q9000014'];
		const world = createWorld(
			matchable({
				[NAMES]: searchCandidates(...[Q1, ...others].map((id) => ({ id, label: NAME }))),
			}),
		);
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'found',
			links: { qid: Q1, matchedBy: 'name' },
		});
	});

	it('matches the whole name: a look-alike that is the only act is not read', async () => {
		const world = createWorld(
			matchable({
				[NAMES]: searchCandidates(
					{ id: Q1, label: 'Example Artists' },
					{ id: Q2, label: 'Example Artist (band)' },
				),
			}),
		);
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'none',
		});
		expect(world.count('claims:')).toBe(0);
	});
});

describe('the name guard and the MusicBrainz artist of this Apple id', () => {
	const MB = { ...BY_NAME, musicBrainzMode: 'when-unbridged' } as const;

	function unbridgedOnMusicBrainz(extra: Routes = {}) {
		const world = createWorld(matchable({ [`search:P434=${MBID_B}`]: searchNone(), ...extra }));
		world.musicbrainz.onLookup = () => [MBID_B];
		return world;
	}

	it('refuses an act whose MusicBrainz ids do not include the one MusicBrainz named', async () => {
		const world = unbridgedOnMusicBrainz();
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, MB)).resolves.toMatchObject({
			status: 'none',
			links: { qid: null, mbid: MBID_B, matchedBy: null },
		});
		expect(world.count('names:')).toBe(1);
	});

	it('accepts an act that lists that MusicBrainz id among others, in any case', async () => {
		const world = unbridgedOnMusicBrainz({
			[`claims:${Q1}:P434`]: claimValues('P434', MBID_A, MBID_B.toUpperCase()),
		});
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, MB)).resolves.toMatchObject({
			status: 'found',
			links: { qid: Q1, matchedBy: 'name', mbid: null },
		});
	});

	it.each(
		(['when-unbridged', 'when-unbridged-or-no-mbid'] as const).flatMap((mode) =>
			(['the P434 search', "the artist's relations", "the item's sitelinks"] as const).map(
				(failing) => [failing, mode] as const,
			),
		),
	)('refuses it too when %s failed behind the lookup that named the artist (%s)', async (failing, mode) => {
		const options = { ...BY_NAME, musicBrainzMode: mode };
		const world = unbridgedOnMusicBrainz();
		if (failing === 'the P434 search') world.routes[`search:P434=${MBID_B}`] = DOWN;
		else if (failing === "the artist's relations") {
			world.musicbrainz.onRelations = () => {
				throw musicBrainzDown();
			};
		} else {
			world.musicbrainz.onRelations = () => [wikidataRelation(Q2)];
			world.routes[`sitelinks:${Q2}`] = DOWN;
		}
		const down = await driven(() => world.bridge.resolveArtistLinks(APPLE_ID, options));
		expect(down).toMatchObject({ status: 'failed', links: { qid: null, matchedBy: null } });
		// The guard was asked, and no wrong match is left to answer after the outage.
		expect(world.count('names:')).toBe(1);
		expect(await storedLinks(world, 'identity:name:')).toEqual([null]);
	});

	it('takes a P434 that is no UUID for no MusicBrainz id at all', async () => {
		const world = createWorld(matchable({ [`claims:${Q1}:P434`]: claimValues('P434', 'not-a-uuid') }));
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'none',
		});
	});
});
