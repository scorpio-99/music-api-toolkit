import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, HttpError, createMemoryCache } from '../../src/core/index';
import { createIdentityBridge, type IdentityArtistLinks } from '../../src/identity/index';
import { configTag, linksKey, nameMatchKey } from '../../src/identity/keys';
import { DEFAULT_IDENTITY_HOME_WIKI_BY_COUNTRY } from '../../src/identity/home-wiki';
import {
	createWikidataClient,
	type WikidataClient,
	type WikidataReadOptions,
} from '../../src/wikidata/index';
import { createWikimediaClient } from '../../src/wikimedia/index';
import { fakeResponse } from '../core/helpers';
import {
	APPLE_ID,
	DAY_MS,
	HOUR_MS,
	MBID_A,
	Q1,
	Q2,
	claimValues,
	createWorld,
	errorBody,
	fakeMusicBrainz,
	musicBrainzDown,
	recordingCache,
	rejectionOf,
	searchCandidates,
	searchHit,
	searchNone,
	sitelinks,
	wikidataRelation,
	type Routes,
	type World,
} from './fixtures';

const SEARCH = `search:P2850=${APPLE_ID}`;
const NAME = 'Example Artist';
const DB_ERROR = 'internal_api_error_DBQueryError';
const DOWN = { status: 500, body: {} };
const CONFIG = configTag(['en'], DEFAULT_IDENTITY_HOME_WIKI_BY_COUNTRY);

afterEach(() => {
	vi.useRealTimers();
});

function takeDown(routes: Routes): void {
	for (const kind of Object.keys(routes)) routes[kind] = DOWN;
}

/** Bridge and Wikidata client on ONE cache that keeps copies for a year, short lifetimes: the
 *  setup in which a cache's own fallback would answer a failed read from an old copy. */
function agedWorld(
	routes: Routes,
	bridge: { linksMs?: number; nameMatchMs?: number; maxStaleMs?: number } = {},
): World {
	vi.useFakeTimers({ toFake: ['Date'] });
	return createWorld(routes, {
		cache: recordingCache({ maxStaleMs: 365 * DAY_MS }),
		wikidataTtl: { readsMs: HOUR_MS },
		bridge: { ttl: { linksMs: HOUR_MS, ...bridge } },
	});
}

describe('an outage past the lifetime of every entry', () => {
	function bridgedRoutes(): Routes {
		return {
			[SEARCH]: searchHit(Q1, 3),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Old Title' }),
			[`claims:${Q1}:P434`]: claimValues('P434', MBID_A),
		};
	}

	it('is answered by the last complete result, marked stale, logged, and not stored again', async () => {
		const routes = bridgedRoutes();
		const world = agedWorld(routes);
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
			links: { wikidataQid: Q1, mbid: MBID_A, titles: { en: 'Old Title' } },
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
		const world = agedWorld(routes);
		const first = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(first).not.toHaveProperty('staleAgeMs');
		vi.setSystemTime(Date.now() + 3 * DAY_MS + 5000);
		takeDown(routes);
		const later = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(later).toMatchObject({ stale: true, staleAgeMs: 3 * DAY_MS + 5000 });
	});

	it('answers "failed" once the copy is older than ttl.maxStaleMs: 30 days by default', async () => {
		const routes = bridgedRoutes();
		const world = agedWorld(routes);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		takeDown(routes);
		vi.setSystemTime(Date.now() + 30 * DAY_MS);
		expect(await world.bridge.resolveArtistLinks(APPLE_ID)).toMatchObject({
			stale: true,
			staleAgeMs: 30 * DAY_MS,
		});
		vi.setSystemTime(Date.now() + 1000);
		const beyond = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(beyond).toMatchObject({ status: 'failed', links: { wikidataQid: null, titles: {} } });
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
			const world = agedWorld(routes, { maxStaleMs });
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
		const world = agedWorld(routes);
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
		const world = agedWorld(routes);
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
		const world = agedWorld(routes);
		await expect(world.bridge.getArticleTitles(APPLE_ID)).resolves.toMatchObject({ qid: Q1 });

		vi.setSystemTime(Date.now() + 3 * DAY_MS);
		routes[`sitelinks:${Q1}`] = DOWN;
		expect(await rejectionOf(world.bridge.getArticleTitles(APPLE_ID))).toBeInstanceOf(HttpError);
	});
});

describe('the name guard reads live evidence', () => {
	function matchable(): Routes {
		return {
			[SEARCH]: searchNone(),
			[`names:${NAME}`]: searchCandidates({ id: Q1, label: NAME }),
			[`claims:${Q1}:P434`]: claimValues('P434', MBID_A),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: NAME }),
		};
	}
	const BY_NAME = { allowNameMatch: true, artistName: NAME } as const;

	it('answers "failed" when the Apple id guard read fails, although an empty answer of it is still held', async () => {
		const routes = matchable();
		const world = agedWorld(routes, { linksMs: 30 * DAY_MS, nameMatchMs: HOUR_MS });
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'found',
			links: { matchedBy: 'name' },
		});

		vi.setSystemTime(Date.now() + 2 * DAY_MS);
		routes[SEARCH] = searchNone();
		routes[`claims:${Q1}:P2850`] = errorBody(DB_ERROR);
		const later = await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		expect(later).toMatchObject({ status: 'failed', links: { wikidataQid: null } });
		expect(later.error).toMatchObject({ code: DB_ERROR });
	});

	it('answers "failed" when the music-act guard read fails on an expired entry', async () => {
		const routes = matchable();
		const world = agedWorld(routes, { linksMs: 30 * DAY_MS, nameMatchMs: HOUR_MS });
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
		).resolves.toMatchObject({ status: 'found', links: { wikidataQid: Q1, matchedBy: 'name' } });
		expect(world.count('names:')).toBe(2);
	});

	it('does not answer another name with a stored match', async () => {
		const world = createWorld(routes());
		await world.bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName: NAME });
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName: 'Somebody Else' }),
		).resolves.toMatchObject({ status: 'none', links: { wikidataQid: null } });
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
		const options = { allowNameMatch: true, musicBrainz: 'when-unbridged' } as const;
		await world.bridge.resolveArtistLinks(APPLE_ID, { ...options, artistName: NAME });
		expect(world.musicbrainz.lookups).toHaveLength(1);
		await world.bridge.resolveArtistLinks(APPLE_ID, { ...options, artistName: NAME });
		expect(world.musicbrainz.lookups).toHaveLength(1);
		await world.bridge.resolveArtistLinks(APPLE_ID, { ...options, artistName: 'Somebody Else' });
		expect(world.musicbrainz.lookups).toHaveLength(2);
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
			first.bridge.resolveArtistLinks(APPLE_ID, { musicBrainz: 'when-unbridged' }),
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
			second.bridge.resolveArtistLinks(APPLE_ID, { musicBrainz: 'when-unbridged' }),
		).resolves.toMatchObject({ status: 'none', links: { mbid: MBID_A } });
		expect(second.musicbrainz.lookups).toHaveLength(1);

		const artistKeys = new Set(cache.written.filter((key) => key.startsWith('identity:mb-artist:')));
		expect(artistKeys.size).toBe(2);
	});
});

describe('refresh', () => {
	function bridged(): Routes {
		return {
			[SEARCH]: searchHit(Q1, 3),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: NAME }),
			[`claims:${Q1}:P434`]: claimValues('P434', MBID_A),
		};
	}

	it('asks every read of a resolve again and stores the new answer', async () => {
		const routes = bridged();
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
		const routes = bridged();
		const world = createWorld(routes);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		takeDown(routes);

		const refreshed = await world.bridge.resolveArtistLinks(APPLE_ID, { refresh: true });
		expect(refreshed).toMatchObject({ status: 'failed', partial: false, links: { wikidataQid: null } });
		expect(refreshed.stale).toBeUndefined();
		expect(refreshed.error).toBeInstanceOf(HttpError);
		// Without it the stored result still answers.
		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'found' });
	});

	it('lets a failed optional read surface as partial instead of the stored complete result', async () => {
		const routes = bridged();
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
		const options = { musicBrainz: 'when-unbridged', allowNameMatch: true, artistName: NAME } as const;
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
			links: { wikidataQid: Q2, matchedBy: 'musicbrainz' },
		});
		expect(world.musicbrainz.lookups).toHaveLength(2);
	});

	it('asks MusicBrainz again for a stored "no artist"', async () => {
		const world = createWorld({ [SEARCH]: searchNone() });
		const options = { musicBrainz: 'when-unbridged' } as const;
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
		const routes = bridged();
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
		const entity = await world.bridge.resolveEntityLinks(Q1, { refresh: true });
		expect(entity).toMatchObject({ status: 'failed' });
		expect(entity.stale).toBeUndefined();
	});
});

describe('the request priority', () => {
	/** A Wikidata client that answers a bridged artist and notes the options of every read. */
	function recordingWikidata() {
		const seen: { read: string; options: WikidataReadOptions | undefined }[] = [];
		function note(read: string, options: WikidataReadOptions | undefined): void {
			seen.push({ read, options });
		}
		const wikidata: WikidataClient = {
			findEntityByExternalId: async (property, _value, options) => {
				note(`search:${property}`, options);
				return property === 'P2850' ? null : { qid: Q1, sitelinkCount: 3 };
			},
			getSitelinks: async (qids, options) => {
				note('sitelinks', options);
				return Object.fromEntries(qids.map((qid) => [qid, { qid, titles: { en: NAME, ja: 'J' } }]));
			},
			getLabels: async (qids, options) => {
				note('labels', options);
				return Object.fromEntries(qids.map((qid) => [qid, 'Label']));
			},
			getClaims: async (_qid, property, options) => {
				note(`claims:${property}`, options);
				if (property === 'P495') return [{ rank: 'normal', value: { id: 'Q17' } }];
				if (property === 'P434') return [{ rank: 'normal', value: MBID_A }];
				return [];
			},
			getGenres: async () => [],
			searchEntities: async (_text, options) => {
				note('names', options);
				return [{ qid: Q1, label: NAME, aliases: [], matchedText: NAME }];
			},
		};
		return { wikidata, seen };
	}

	it.each(['high', 'low'] as const)(
		'reaches every Wikidata read of a resolve, the name match and the list path (%s)',
		async (priority) => {
			const { wikidata, seen } = recordingWikidata();
			const musicbrainz = fakeMusicBrainz();
			musicbrainz.onLookup = () => [MBID_A];
			const bridge = createIdentityBridge({ wikidata, musicbrainz, cache: false });

			await bridge.resolveArtistLinks(APPLE_ID, { musicBrainz: 'when-unbridged', priority });
			await bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName: NAME, priority });
			await bridge.resolveEntityLinks(Q1, { priority });
			await bridge.getArticleTitles(APPLE_ID, { knownQid: Q1, priority });
			await bridge.findEntityByAppleId(APPLE_ID, { priority });

			const reads = new Set(seen.map((entry) => entry.read));
			for (const read of [
				'search:P2850',
				'search:P434',
				'sitelinks',
				'labels',
				'names',
				'claims:P434',
				'claims:P2850',
				'claims:P571',
				'claims:P2031',
				'claims:P495',
			]) {
				expect(reads).toContain(read);
			}
			for (const entry of seen) expect(entry.options?.priority, entry.read).toBe(priority);
		},
	);

	it('lets a high resolve overtake queued normal ones on the shared gate', async () => {
		const sent: string[] = [];
		const wikimedia = createWikimediaClient({
			userAgent: 'example-app/1.0 (https://example.org/contact)',
			limits: { minIntervalMs: 0, requestsPerSecond: 1_000 },
			slowRequest: false,
			// Answered a moment later, as a network does: what the answer sets off is queued
			// before the request after it finishes.
			fetch: async (url) => {
				const query = new URL(url).searchParams;
				const qid = query.get('ids') ?? query.get('entity') ?? '';
				const search = (query.get('gsrsearch') ?? '').replace(
					'haswbstatement:P2850=100000000',
					'Q900000',
				);
				sent.push(
					query.get('action') === 'query'
						? `search:${search}`
						: query.get('action') === 'wbgetentities'
							? `sitelinks:${qid}`
							: `claims:${qid}`,
				);
				await new Promise((resolve) => setTimeout(resolve, 2));
				if (query.get('action') === 'query') return fakeResponse(searchHit(search, 3));
				if (query.get('action') === 'wbgetentities') return fakeResponse(sitelinks(qid, { en: qid }));
				return fakeResponse(claimValues(query.get('property') ?? ''));
			},
		});
		const bridge = createIdentityBridge({ wikidata: createWikidataClient({ wikimedia }) });

		// All three are queued in the same turn: the gate's serial Action lane orders them.
		const results = await Promise.all([
			bridge.resolveArtistLinks(APPLE_ID),
			bridge.resolveArtistLinks('1000000002'),
			bridge.resolveArtistLinks('1000000003', { priority: 'high' }),
		]);
		expect(results.map((result) => result.links.wikidataQid)).toEqual([Q1, Q2, 'Q9000003']);

		const high = (kind: string) => kind.endsWith('Q9000003');
		const at = (kind: string) => sent.indexOf(kind);
		// The first search was on its way when the others queued; the high one overtakes the
		// normal one that was queued before it, and keeps the lane for its own next request.
		expect(sent.slice(0, 3)).toEqual([`search:${Q1}`, 'search:Q9000003', 'sitelinks:Q9000003']);
		// The sitelinks read carries the priority: queued after the first artist's, sent before.
		expect(at('sitelinks:Q9000003')).toBeLessThan(at(`sitelinks:${Q1}`));
		// And so does every claims read: all five of the high resolve go before any other.
		const claimReads = sent.filter((kind) => kind.startsWith('claims:'));
		expect(claimReads).toHaveLength(15);
		expect(claimReads.slice(0, 5).every(high)).toBe(true);
		// Search, sitelinks and five claims: the high resolve's seven requests in a row.
		expect(sent.slice(1, 8).every(high)).toBe(true);
	});
});

describe('what the stored copies look like', () => {
	it('keeps a complete result free of the stale mark in the store', async () => {
		const cache = createMemoryCache();
		const world = createWorld(
			{ [SEARCH]: searchHit(Q1, 3), [`sitelinks:${Q1}`]: sitelinks(Q1, { en: NAME }) },
			{ cache: { ...cache, written: [] } },
		);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		const stored = await cache.peek<IdentityArtistLinks>(linksKey(CONFIG, APPLE_ID));
		expect(stored?.value).not.toHaveProperty('stale');
		expect(stored?.value).toMatchObject({ wikidataQid: Q1 });
	});
});
