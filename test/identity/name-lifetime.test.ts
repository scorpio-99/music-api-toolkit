import { afterEach, describe, expect, it, vi } from 'vitest';
import { nameMatchKey } from '../../src/identity/keys';
import {
	APPLE_ID,
	BY_NAME,
	CONFIG,
	DAY_MS,
	DB_ERROR,
	HOUR_MS,
	MBID_A,
	MBID_B,
	NAME,
	NAMES,
	Q1,
	Q2,
	SEARCH,
	claimValues,
	createWorld,
	errorBody,
	matchable,
	musicBrainzDown,
	searchCandidates,
	searchNone,
	shortLivedWorld,
	sitelinks,
	type Routes,
} from './fixtures';

afterEach(() => {
	vi.useRealTimers();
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
		expect(result).toMatchObject({ status: 'failed', links: { qid: null } });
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
			down.bridge.resolveArtistLinks(APPLE_ID, { ...BY_NAME, musicBrainzMode: 'when-unbridged' }),
		).resolves.toMatchObject({ status: 'failed' });
		expect(down.count('names:')).toBe(1);

		const answered = createWorld(matchable({ [NAMES]: searchCandidates() }));
		await expect(
			answered.bridge.resolveArtistLinks(APPLE_ID, { ...BY_NAME, musicBrainzMode: 'when-unbridged' }),
		).resolves.toMatchObject({ status: 'none' });
		expect(answered.musicbrainz.lookups).toHaveLength(1);
	});

	it('answers with the name match when MusicBrainz is down', async () => {
		const world = createWorld(matchable());
		world.musicbrainz.onLookup = () => {
			throw musicBrainzDown();
		};
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { ...BY_NAME, musicBrainzMode: 'when-unbridged' }),
		).resolves.toMatchObject({
			status: 'found',
			partial: false,
			links: { qid: Q1, matchedBy: 'name' },
		});
	});

	it('never hands a stored name match to a call without the option', async () => {
		const world = createWorld(matchable());
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'found',
		});
		const requests = world.sent.length;

		for (const options of [{}, { artistName: NAME }, { musicBrainzMode: 'when-unbridged' } as const]) {
			await expect(world.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
				status: 'none',
				links: { qid: null, matchedBy: null },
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
			links: { qid: Q1, matchedBy: 'name', mbid: null, activeSince: null },
		});
		expect(world.writtenKeys('identity:name:')).toEqual([]);

		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			partial: false,
			links: { activeSince: 1998 },
		});
		expect(world.writtenKeys('identity:name:')).toHaveLength(1);
	});
});

describe('a configured lifetime', () => {
	it('keeps a configured ttl.nameMatchMs as the lifetime of a match', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const world = createWorld(matchable(), { bridge: { ttl: { nameMatchMs: HOUR_MS } } });
		await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		vi.setSystemTime(Date.now() + HOUR_MS / 2);
		await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		expect(world.count('names:')).toBe(1);
		vi.setSystemTime(Date.now() + HOUR_MS);
		await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		expect(world.count('names:')).toBe(2);
	});
});

describe('the name match and MusicBrainz', () => {
	const OPTIONS = { ...BY_NAME, musicBrainzMode: 'when-unbridged' } as const;

	it.each(['when-unbridged', 'when-unbridged-or-no-mbid'] as const)(
		'does not ask MusicBrainz while a name match is fresh, and asks it first again once it expired (%s)',
		async (musicBrainzMode) => {
			vi.useFakeTimers({ toFake: ['Date'] });
			const world = createWorld(matchable());
			world.musicbrainz.onLookup = () => {
				throw musicBrainzDown();
			};
			const options = { ...BY_NAME, musicBrainzMode };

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
			await expect(
				world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode }),
			).resolves.toMatchObject({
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

	it('does not let a stored match stand in for MusicBrainz when the Apple id search fails in the call', async () => {
		// The search is read again on every call, so it can fail on the second.
		const world = createWorld(matchable(), { wikidataCache: false });
		const options = { ...BY_NAME, musicBrainzMode: 'when-unbridged-or-no-mbid' } as const;
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
			links: { matchedBy: 'name' },
		});
		world.routes[SEARCH] = errorBody(DB_ERROR);
		const later = await world.bridge.resolveArtistLinks(APPLE_ID, options);
		expect(later.links.matchedBy).toBeNull();
		expect(world.count('search:P2850')).toBe(2);
	});

	it('lets an identifier replace the guess once MusicBrainz answers', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const world = createWorld(matchable({ [`sitelinks:${Q2}`]: sitelinks(Q2, { en: NAME }) }));
		world.musicbrainz.onLookup = () => {
			throw musicBrainzDown();
		};
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, OPTIONS)).resolves.toMatchObject({
			links: { qid: Q1, matchedBy: 'name' },
		});

		world.musicbrainz.onLookup = () => [MBID_B];
		world.musicbrainz.onRelations = () => [
			{ type: 'wikidata', url: `https://www.wikidata.org/wiki/${Q2}`, ended: false },
		];
		vi.setSystemTime(Date.now() + 25 * HOUR_MS);
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, OPTIONS)).resolves.toMatchObject({
			status: 'found',
			links: { qid: Q2, matchedBy: 'musicbrainz', mbid: MBID_B },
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

describe('the name guard reads live evidence', () => {
	it('answers "failed" when the Apple id guard read fails, although an empty answer of it is still held', async () => {
		const routes = matchable();
		const world = shortLivedWorld(routes, { ttl: { linksMs: 30 * DAY_MS, nameMatchMs: HOUR_MS } });
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'found',
			links: { matchedBy: 'name' },
		});

		vi.setSystemTime(Date.now() + 2 * DAY_MS);
		routes[SEARCH] = searchNone();
		routes[`claims:${Q1}:P2850`] = errorBody(DB_ERROR);
		const later = await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		expect(later).toMatchObject({ status: 'failed', links: { qid: null } });
		expect(later.error).toMatchObject({ code: DB_ERROR });
	});

	it('answers "failed" when the music-act guard read fails on an expired entry', async () => {
		const routes = matchable();
		const world = shortLivedWorld(routes, { ttl: { linksMs: 30 * DAY_MS, nameMatchMs: HOUR_MS } });
		await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);

		vi.setSystemTime(Date.now() + 2 * DAY_MS);
		routes[`claims:${Q1}:P434`] = errorBody(DB_ERROR);
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'failed',
		});
		expect(world.writtenKeys('identity:name:')).toHaveLength(1);
	});
});

describe('the name verdict belongs to the name', () => {
	const routes = (): Routes => ({
		[SEARCH]: searchNone(),
		'names:Localised Name': searchCandidates(),
		'names:Somebody Else': searchCandidates(),
		[`names:${NAME}`]: searchCandidates({ id: Q1, label: NAME }),
		'names:  EXAMPLE artíst ': searchCandidates({ id: Q1, label: NAME }),
		[`claims:${Q1}:P434`]: claimValues('P434', MBID_A),
		[`sitelinks:${Q1}`]: sitelinks(Q1, { en: NAME }),
	});

	it('does not answer the right name with the "no acceptable item" of another name', async () => {
		const world = createWorld(routes());
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName: 'Localised Name' }),
		).resolves.toMatchObject({ status: 'none' });
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName: NAME }),
		).resolves.toMatchObject({ status: 'found', links: { qid: Q1, matchedBy: 'name' } });
		expect(world.count('names:')).toBe(2);
	});

	it('does not answer another name with a stored match', async () => {
		const world = createWorld(routes());
		await world.bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName: NAME });
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName: 'Somebody Else' }),
		).resolves.toMatchObject({ status: 'none', links: { qid: null } });
		expect(world.count('names:')).toBe(2);
	});

	it('keeps concurrent calls with two names apart', async () => {
		const world = createWorld(routes());
		const [right, wrong] = await Promise.all([
			world.bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName: NAME }),
			world.bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName: 'Somebody Else' }),
		]);
		expect(right).toMatchObject({ status: 'found', links: { matchedBy: 'name' } });
		expect(wrong).toMatchObject({ status: 'none' });
	});

	it('shares one verdict between spellings that fold to the same name', async () => {
		const world = createWorld(routes());
		await world.bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName: NAME });
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, {
				allowNameMatch: true,
				artistName: '  EXAMPLE artíst ',
			}),
		).resolves.toMatchObject({ status: 'found', links: { matchedBy: 'name' } });
		expect(world.count('names:')).toBe(1);
		expect(new Set(world.writtenKeys('identity:name:'))).toEqual(
			new Set([nameMatchKey(CONFIG, APPLE_ID, 'example artist')]),
		);
	});

	it('still skips MusicBrainz only for the name the stored match was reached with', async () => {
		const world = createWorld(routes());
		world.musicbrainz.onLookup = () => {
			throw musicBrainzDown();
		};
		const options = { allowNameMatch: true, musicBrainzMode: 'when-unbridged' } as const;
		await world.bridge.resolveArtistLinks(APPLE_ID, { ...options, artistName: NAME });
		expect(world.musicbrainz.lookups).toHaveLength(1);
		await world.bridge.resolveArtistLinks(APPLE_ID, { ...options, artistName: NAME });
		expect(world.musicbrainz.lookups).toHaveLength(1);
		await world.bridge.resolveArtistLinks(APPLE_ID, { ...options, artistName: 'Somebody Else' });
		expect(world.musicbrainz.lookups).toHaveLength(2);
	});
});
