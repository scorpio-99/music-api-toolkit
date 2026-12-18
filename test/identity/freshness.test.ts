import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, HttpError } from '../../src/core/index';
import { linksKey } from '../../src/identity/keys';
import {
	APPLE_ID,
	BY_NAME,
	CONFIG,
	DAY_MS,
	DB_ERROR,
	DOWN,
	HOUR_MS,
	MBID_A,
	NAME,
	NAMES,
	Q1,
	Q2,
	SEARCH,
	agedWorld,
	bridgedRoutes,
	claimValues,
	createWorld,
	driven,
	errorBody,
	matchable,
	musicBrainzDown,
	recordingCache,
	rejectionOf,
	searchCandidates,
	searchHit,
	searchNone,
	shortLivedWorld,
	sitelinks,
	takeDown,
	wikidataRelation,
	type Routes,
} from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

describe('an outage past the lifetime of every entry', () => {
	it('is answered by the last complete result, marked stale, logged, and not stored again', async () => {
		const routes = bridgedRoutes();
		const world = shortLivedWorld(routes);
		const first = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(first).toMatchObject({ status: 'found', partial: false });
		expect(first.stale).toBeUndefined();
		const key = linksKey(CONFIG, APPLE_ID);
		const written = world.writtenKeys(key).length;

		vi.setSystemTime(Date.now() + 3 * DAY_MS);
		takeDown(routes);
		const later = await world.bridge.resolveArtistLinks(APPLE_ID);

		expect(later).toMatchObject({
			status: 'found',
			partial: false,
			stale: true,
			links: { qid: Q1, mbid: MBID_A, titles: { en: 'Example Artist' } },
		});
		expect(later.error).toBeInstanceOf(HttpError);
		expect(world.warnings).toHaveLength(1);
		// The old copy answered; it was not written back as a new entry with a new lifetime.
		expect(world.writtenKeys(key)).toHaveLength(written);
		expect((await world.cache.peek(key))?.ageMs).toBe(3 * DAY_MS);
		// No Wikidata read was papered over on the way: the search was asked and failed.
		expect(world.count('search:')).toBe(2);
	});

	it('says how old the copy is that answered', async () => {
		const routes = bridgedRoutes();
		const world = shortLivedWorld(routes);
		const first = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(first).not.toHaveProperty('staleAgeMs');
		vi.setSystemTime(Date.now() + 3 * DAY_MS + 5000);
		takeDown(routes);
		const later = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(later).toMatchObject({ stale: true, staleAgeMs: 3 * DAY_MS + 5000 });
	});

	it('answers "failed" once the copy is older than ttl.maxStaleMs: 30 days by default', async () => {
		const routes = bridgedRoutes();
		const world = shortLivedWorld(routes);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		takeDown(routes);
		vi.setSystemTime(Date.now() + 30 * DAY_MS);
		expect(await world.bridge.resolveArtistLinks(APPLE_ID)).toMatchObject({
			stale: true,
			staleAgeMs: 30 * DAY_MS,
		});
		vi.setSystemTime(Date.now() + 1000);
		const beyond = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(beyond).toMatchObject({ status: 'failed', links: { qid: null, titles: {} } });
		expect(beyond.stale).toBeUndefined();
		expect(beyond).not.toHaveProperty('staleAgeMs');
		expect(beyond.error).toBeInstanceOf(HttpError);
	});

	it('honours a configured ttl.maxStaleMs, and 0 switches stale answers off', async () => {
		for (const [maxStaleMs, age, stale] of [
			[2 * DAY_MS, 2 * DAY_MS, true],
			[2 * DAY_MS, 2 * DAY_MS + 1, false],
			[0, 2 * HOUR_MS, false],
		] as const) {
			vi.useRealTimers();
			const routes = bridgedRoutes();
			const world = shortLivedWorld(routes, { ttl: { maxStaleMs } });
			await world.bridge.resolveArtistLinks(APPLE_ID);
			takeDown(routes);
			vi.setSystemTime(Date.now() + age);
			const later = await world.bridge.resolveArtistLinks(APPLE_ID);
			expect(later.status).toBe(stale ? 'found' : 'failed');
			expect(later.stale).toBe(stale ? true : undefined);
		}
	});

	it('refuses a ttl.maxStaleMs that is no age', () => {
		for (const maxStaleMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => createWorld({}, { bridge: { ttl: { maxStaleMs } } })).toThrow(ConfigError);
		}
	});

	it('answers "failed" when no complete result was ever stored for the artist', async () => {
		const routes = bridgedRoutes();
		const world = shortLivedWorld(routes);
		// Only the Wikidata reads are stored: through the titles-only path.
		await world.bridge.getArticleTitles(APPLE_ID);

		vi.setSystemTime(Date.now() + 3 * DAY_MS);
		takeDown(routes);
		const result = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(result).toMatchObject({ status: 'failed', partial: false });
		expect(result.stale).toBeUndefined();
		expect(world.writtenKeys('identity:')).toEqual([]);
	});

	it('is reported partial, never complete, when one optional read fails on an expired entry', async () => {
		const routes = bridgedRoutes();
		const world = shortLivedWorld(routes);
		await world.bridge.getArticleTitles(APPLE_ID);
		// The P434 claims are stored by a read outside the resolve.
		await world.bridge.resolveEntityLinks(Q1);
		world.cache.clear(['identity:']);

		vi.setSystemTime(Date.now() + 3 * DAY_MS);
		routes[`claims:${Q1}:P434`] = DOWN;
		const result = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(result).toMatchObject({ status: 'found', partial: true, links: { mbid: null } });
		expect(result.stale).toBeUndefined();
	});

	it('lets getArticleTitles reject instead of answering from expired Wikidata entries', async () => {
		const routes = bridgedRoutes();
		const world = shortLivedWorld(routes);
		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toMatchObject({ qid: Q1 });

		vi.setSystemTime(Date.now() + 3 * DAY_MS);
		routes[`sitelinks:${Q1}`] = DOWN;
		expect(await rejectionOf(world.bridge.getArticleTitles(APPLE_ID))).toBeInstanceOf(HttpError);
	});
});

describe('stored copies answer only what they may', () => {
	it('a partial result of another item is not answered by the copy of the old one', async () => {
		const world = agedWorld({
			...bridgedRoutes(),
			[SEARCH]: [searchHit(Q1, 3), searchHit(Q2, 3)],
			[`sitelinks:${Q2}`]: sitelinks(Q2, { en: 'Other Artist' }),
			[`claims:${Q2}:P434`]: errorBody(DB_ERROR),
		});
		await world.bridge.resolveArtistLinks(APPLE_ID);
		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		const later = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(later).toMatchObject({ status: 'found', partial: true, links: { qid: Q2 } });
		expect(later.stale).toBeUndefined();
	});

	it.each([
		['the MusicBrainz artist lookup', 'lookup'],
		['the Wikidata relation read', 'relations'],
	] as const)(
		"an expired MusicBrainz entry never answers a failure of %s under 'never'",
		async (_what, failing) => {
			const routes: Routes = {
				[SEARCH]: searchNone(),
				[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
			};
			const world = agedWorld(routes, { staleOnError: 'never' });
			world.musicbrainz.onLookup = () => [MBID_A];
			world.musicbrainz.onRelations = () => [wikidataRelation(Q1)];
			const options = { musicBrainzMode: 'when-unbridged' } as const;
			await expect(world.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
				status: 'found',
				links: { matchedBy: 'musicbrainz' },
			});

			vi.setSystemTime(Date.now() + 8 * DAY_MS);
			if (failing === 'lookup') {
				world.musicbrainz.onLookup = () => {
					throw musicBrainzDown();
				};
			} else {
				world.musicbrainz.onRelations = () => {
					throw musicBrainzDown();
				};
			}
			await expect(world.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
				status: 'failed',
			});
		},
	);

	it('maxStaleMs 0 refuses even a copy stored this very moment', async () => {
		const world = agedWorld(
			{ ...bridgedRoutes(), [SEARCH]: [searchHit(Q1, 3), errorBody(DB_ERROR)] },
			{ staleOnError: 'reads-and-refresh', ttl: { maxStaleMs: 0 } },
		);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, { refresh: true })).resolves.toMatchObject({
			status: 'failed',
		});
	});

	it('the item a MusicBrainz-enabled resolve stored answers the titles path only within maxStaleMs', async () => {
		const world = agedWorld({
			[SEARCH]: searchNone(),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		world.musicbrainz.onLookup = () => [MBID_A];
		world.musicbrainz.onRelations = () => [wikidataRelation(Q1)];
		await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		vi.setSystemTime(Date.now() + 29 * DAY_MS);
		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toMatchObject({ qid: Q1 });
		vi.setSystemTime(Date.now() + 2 * DAY_MS);
		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toBeNull();
	});
});

describe('the MusicBrainz artist entry', () => {
	it('is kept apart for two storefront lists on one cache', async () => {
		const cache = recordingCache();
		const first = createWorld(
			{ [SEARCH]: searchNone() },
			{ cache, bridge: { appleStorefronts: ['us'] } },
		);
		await expect(
			first.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' }),
		).resolves.toMatchObject({ status: 'none', links: { mbid: null } });
		expect(first.musicbrainz.lookups).toHaveLength(1);

		// The artist is stored under the Japanese form only: the first list's "no artist" says
		// nothing about this one.
		const second = createWorld(
			{ [SEARCH]: searchNone(), [`search:P434=${MBID_A}`]: searchNone() },
			{ cache, bridge: { appleStorefronts: ['jp'] } },
		);
		second.musicbrainz.onLookup = () => [MBID_A];
		await expect(
			second.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' }),
		).resolves.toMatchObject({ status: 'none', links: { mbid: MBID_A } });
		expect(second.musicbrainz.lookups).toHaveLength(1);

		const artistKeys = new Set(cache.written.filter((key) => key.startsWith('identity:mb-artist:')));
		expect(artistKeys.size).toBe(2);
	});
});

describe('refresh', () => {
	it('asks every read of a resolve again and stores the new answer', async () => {
		const routes = bridgedRoutes();
		const world = createWorld(routes);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		const cold = world.sent.length;
		await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(world.sent).toHaveLength(cold);

		routes[`sitelinks:${Q1}`] = sitelinks(Q1, { en: 'New Title' });
		const refreshed = await world.bridge.resolveArtistLinks(APPLE_ID, { refresh: true });
		expect(refreshed).toMatchObject({ status: 'found', links: { titles: { en: 'New Title' } } });
		expect(world.sent.slice(cold)).toEqual(world.sent.slice(0, cold));

		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({
			links: { titles: { en: 'New Title' } },
		});
		expect(world.sent).toHaveLength(2 * cold);
	});

	it('lets a failure surface as "failed" although a complete result is stored and fresh', async () => {
		const routes = bridgedRoutes();
		const world = createWorld(routes);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		takeDown(routes);

		const refreshed = await world.bridge.resolveArtistLinks(APPLE_ID, { refresh: true });
		expect(refreshed).toMatchObject({ status: 'failed', partial: false, links: { qid: null } });
		expect(refreshed.stale).toBeUndefined();
		expect(refreshed.error).toBeInstanceOf(HttpError);
		// Without it the stored result still answers.
		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'found' });
	});

	it('lets a failed optional read surface as partial instead of the stored complete result', async () => {
		const routes = bridgedRoutes();
		const world = createWorld(routes);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		routes[`claims:${Q1}:P434`] = DOWN;

		const refreshed = await world.bridge.resolveArtistLinks(APPLE_ID, { refresh: true });
		expect(refreshed).toMatchObject({ status: 'found', partial: true, links: { mbid: null } });
		expect(refreshed.stale).toBeUndefined();
	});

	it('reaches MusicBrainz again, and never ends in a stored name match', async () => {
		const routes: Routes = {
			[SEARCH]: searchNone(),
			[`names:${NAME}`]: searchCandidates({ id: Q1, label: NAME }),
			[`claims:${Q1}:P434`]: claimValues('P434', MBID_A),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: NAME }),
			[`sitelinks:${Q2}`]: sitelinks(Q2, { en: 'Identified Artist' }),
		};
		const world = createWorld(routes);
		world.musicbrainz.onLookup = () => {
			throw musicBrainzDown();
		};
		const options = {
			musicBrainzMode: 'when-unbridged',
			allowNameMatch: true,
			artistName: NAME,
		} as const;
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
			links: { matchedBy: 'name' },
		});
		expect(world.musicbrainz.lookups).toHaveLength(1);

		world.musicbrainz.onLookup = () => [MBID_A];
		world.musicbrainz.onRelations = () => [wikidataRelation(Q2)];
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { ...options, refresh: true }),
		).resolves.toMatchObject({
			status: 'found',
			links: { qid: Q2, matchedBy: 'musicbrainz' },
		});
		expect(world.musicbrainz.lookups).toHaveLength(2);
	});

	it('asks the name match again', async () => {
		const world = createWorld(matchable());
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			links: { qid: Q1, matchedBy: 'name' },
		});
		world.routes[NAMES] = searchCandidates({ id: Q2, label: 'Another Act' });
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { ...BY_NAME, refresh: true }),
		).resolves.toMatchObject({ status: 'none', links: { qid: null } });
		expect(world.count('names:')).toBe(2);
	});

	it('asks MusicBrainz again for the Wikidata relation of its artist', async () => {
		const world = createWorld({
			[SEARCH]: searchNone(),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: NAME }),
			[`sitelinks:${Q2}`]: sitelinks(Q2, { en: NAME }),
		});
		world.musicbrainz.onLookup = () => [MBID_A];
		world.musicbrainz.onRelations = () => [wikidataRelation(Q1)];
		const options = { musicBrainzMode: 'when-unbridged' } as const;
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
			links: { qid: Q1 },
		});
		world.musicbrainz.onRelations = () => [wikidataRelation(Q2)];
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { ...options, refresh: true }),
		).resolves.toMatchObject({ links: { qid: Q2 } });
	});

	it('asks MusicBrainz again for a stored "no artist"', async () => {
		const world = createWorld({ [SEARCH]: searchNone() });
		const options = { musicBrainzMode: 'when-unbridged' } as const;
		await world.bridge.resolveArtistLinks(APPLE_ID, options);
		await world.bridge.resolveArtistLinks(APPLE_ID, options);
		expect(world.musicbrainz.lookups).toHaveLength(1);
		expect(world.count('search:')).toBe(1);

		await world.bridge.resolveArtistLinks(APPLE_ID, { ...options, refresh: true });
		expect(world.musicbrainz.lookups).toHaveLength(2);
		// One search for the whole call: the MusicBrainz-enabled resolve reuses its answer.
		expect(world.count('search:')).toBe(2);
	});

	it('works on resolveEntityLinks, getArticleTitles and findEntityByAppleId the same way', async () => {
		const routes = bridgedRoutes();
		const world = createWorld(routes);
		await world.bridge.resolveEntityLinks(Q1);
		await world.bridge.getArticleTitles(APPLE_ID);
		await world.bridge.findEntityByAppleId(APPLE_ID);
		const warm = world.sent.length;
		await world.bridge.resolveEntityLinks(Q1);
		await world.bridge.getArticleTitles(APPLE_ID);
		await world.bridge.findEntityByAppleId(APPLE_ID);
		expect(world.sent).toHaveLength(warm);

		await world.bridge.findEntityByAppleId(APPLE_ID, { refresh: true });
		expect(world.sent.slice(warm)).toEqual([SEARCH]);
		await world.bridge.getArticleTitles(APPLE_ID, { refresh: true });
		expect(world.sent.slice(warm + 1)).toEqual([SEARCH, `sitelinks:${Q1}`]);
		await world.bridge.resolveEntityLinks(Q1, { refresh: true });
		expect(world.sent.slice(warm + 3)).toContain(`sitelinks:${Q1}`);

		takeDown(routes);
		expect(
			await rejectionOf(world.bridge.findEntityByAppleId(APPLE_ID, { refresh: true })),
		).toBeInstanceOf(HttpError);
		expect(await rejectionOf(world.bridge.getArticleTitles(APPLE_ID, { refresh: true }))).toBeInstanceOf(
			HttpError,
		);
		const entity = await driven(() => world.bridge.resolveEntityLinks(Q1, { refresh: true }));
		expect(entity).toMatchObject({ status: 'failed' });
		expect(entity.stale).toBeUndefined();
	});
});
