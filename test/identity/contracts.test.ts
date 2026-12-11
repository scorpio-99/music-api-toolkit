import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, MusicApiError, RateLimitError, isParseError } from '../../src/core/index';
import { hostOfError } from '../../src/identity/log';
import { createIdentityBridge, type IdentityBridgeConfig } from '../../src/identity/index';
import {
	APPLE_ID,
	DAY_MS,
	HOUR_MS,
	MBID_A,
	MBID_B,
	Q1,
	Q2,
	claimValues,
	createWorld,
	errorBody,
	musicBrainzDown,
	recordingCache,
	rejectionOf,
	searchCandidates,
	searchHit,
	searchNone,
	sitelinks,
	wikidataRelation,
	type Routes,
} from './fixtures';

const SEARCH = `search:P2850=${APPLE_ID}`;
const DB_ERROR = 'internal_api_error_DBQueryError';
const NAME = 'Example Artist';
const NAMES = `names:${NAME}`;
const BY_NAME = { allowNameMatch: true, artistName: NAME } as const;

afterEach(() => {
	vi.useRealTimers();
});

function bridged(): Routes {
	return { [SEARCH]: searchHit(Q1, 3), [`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }) };
}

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

/** The Wikidata client stores nothing, so every read reaches the fake network; the bridge's
 *  cache keeps its entries for a year. */
function agedWorld(routes: Routes, bridge: Partial<IdentityBridgeConfig> = {}) {
	vi.useFakeTimers({ toFake: ['Date'] });
	return createWorld(routes, {
		wikidataCache: false,
		cache: recordingCache({ maxStaleMs: 365 * DAY_MS }),
		bridge,
	});
}

describe('results are frozen', () => {
	it('hands out links a caller cannot change, so the next caller gets what was stored', async () => {
		const world = createWorld(bridged());
		const first = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(Object.isFrozen(first.links)).toBe(true);
		expect(Object.isFrozen(first.links.titles)).toBe(true);
		// The type says read-only; the runtime holds it against a caller that writes anyway.
		const writable = first.links as unknown as { titles: Record<string, string>; qid: string };
		expect(() => {
			writable.titles.en = 'Changed';
		}).toThrow(TypeError);
		expect(() => {
			writable.qid = Q2;
		}).toThrow(TypeError);
		expect((await world.bridge.resolveArtistLinks(APPLE_ID)).links).toMatchObject({
			qid: Q1,
			titles: { en: 'Example Artist' },
		});
		const failed = await createWorld({ [SEARCH]: errorBody(DB_ERROR) }).bridge.resolveArtistLinks(
			APPLE_ID,
		);
		expect(failed.status).toBe('failed');
		expect(Object.isFrozen(failed.links.titles)).toBe(true);
	});

	it('freezes a stale answer and a name match too', async () => {
		const world = agedWorld({ [SEARCH]: [searchHit(Q1, 3), errorBody(DB_ERROR)], ...bridged() });
		world.routes[SEARCH] = [searchHit(Q1, 3), errorBody(DB_ERROR)];
		await world.bridge.resolveArtistLinks(APPLE_ID);
		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		const stale = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(stale.stale).toBe(true);
		expect(Object.isFrozen(stale.links)).toBe(true);

		const byName = await createWorld(matchable()).bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		expect(byName.links.matchedBy).toBe('name');
		expect(Object.isFrozen(byName.links.titles)).toBe(true);
	});
});

describe('a mistake in the code is no outage', () => {
	function brokenWikidata(state: { broken: boolean }): IdentityBridgeConfig['wikidata'] {
		return {
			findEntityByExternalId: async () => {
				if (state.broken) throw new TypeError('x is not a function');
				return { qid: Q1, sitelinkCount: 3 };
			},
			getSitelinks: async () => ({ [Q1]: { qid: Q1, titles: { en: 'Example Artist' } } }),
			getClaims: async () => [],
			getLabels: async () => ({}),
			searchEntities: async () => {
				throw new RangeError('limit out of range');
			},
		} as unknown as IdentityBridgeConfig['wikidata'];
	}

	it('rejects with the TypeError instead of answering "failed" or a stored copy', async () => {
		const state = { broken: false };
		const bridge = createIdentityBridge({
			wikidata: brokenWikidata(state),
			staleOnError: 'reads-and-refresh',
		});
		await expect(bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'found' });
		state.broken = true;
		expect(await rejectionOf(bridge.resolveArtistLinks(APPLE_ID, { refresh: true }))).toBeInstanceOf(
			TypeError,
		);
	});

	it('rejects with a RangeError from the name route', async () => {
		const wikidata = {
			...brokenWikidata({ broken: false }),
			findEntityByExternalId: async () => null,
		} as unknown as IdentityBridgeConfig['wikidata'];
		const bridge = createIdentityBridge({ wikidata });
		expect(await rejectionOf(bridge.resolveArtistLinks(APPLE_ID, BY_NAME))).toBeInstanceOf(RangeError);
	});
});

describe('configuration and ids a JavaScript caller can get wrong', () => {
	it('refuses a musicBrainz value that is not a MusicBrainz client', () => {
		const { wikidata } = { wikidata: { findEntityByExternalId: async () => null } };
		const create = (musicbrainz: unknown) => () =>
			createIdentityBridge({ wikidata, musicBrainz: musicbrainz } as unknown as IdentityBridgeConfig);
		expect(create({})).toThrow(ConfigError);
		expect(create({ findArtistIdsByUrls: async () => [] })).toThrow(ConfigError);
		expect(create(null)).toThrow(ConfigError);
		expect(create(undefined)).not.toThrow();
	});

	it('refuses a numeric Apple id that has lost digits; the same id as a string is searched as written', async () => {
		const world = createWorld({ 'search:P2850=9007199254740993': searchNone() });
		for (const id of [2 ** 53 + 2, 1e21, 1.5, -1]) {
			expect(await rejectionOf(world.bridge.resolveArtistLinks(id))).toBeInstanceOf(TypeError);
			expect(await rejectionOf(world.bridge.findEntityByAppleId(id))).toBeInstanceOf(TypeError);
		}
		await expect(world.bridge.resolveArtistLinks('9007199254740993')).resolves.toMatchObject({
			status: 'none',
		});
		expect(world.sent).toEqual(['search:P2850=9007199254740993']);
	});

	it('reads only own entries: an edition named "constructor" is no title', async () => {
		const world = createWorld(bridged(), { bridge: { languages: ['en', 'constructor'] } });
		const result = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(Object.keys(result.links.titles)).toEqual(['en']);
		const titles = await world.bridge.getArticleTitles(APPLE_ID);
		expect(Object.keys(titles?.titles ?? {})).toEqual(['en']);
	});

	it('names a provider called "constructor" as it is in a log line', () => {
		const error = new MusicApiError('x', { provider: 'constructor' });
		expect(hostOfError(error)).toBe('constructor');
		expect(hostOfError(new MusicApiError('x', { provider: 'wikidata' }))).toBe('www.wikidata.org');
	});
});

describe('a sitelinks answer that does not mention the item', () => {
	it('is a failure on the titles path as on the full resolve', async () => {
		const wikidata = {
			findEntityByExternalId: async () => ({ qid: Q1, sitelinkCount: 3 }),
			getSitelinks: async () => ({}),
		} as unknown as IdentityBridgeConfig['wikidata'];
		const bridge = createIdentityBridge({ wikidata });
		expect(isParseError(await rejectionOf(bridge.getArticleTitles(APPLE_ID)))).toBe(true);
		expect(isParseError(await rejectionOf(bridge.getEntityArticleTitles(Q1)))).toBe(true);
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

	it('takes a P434 that is no UUID for no MusicBrainz id at all', async () => {
		const world = createWorld(matchable({ [`claims:${Q1}:P434`]: claimValues('P434', 'not-a-uuid') }));
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			status: 'none',
		});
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

describe('stored copies answer only what they may', () => {
	it('a partial result of another item is not answered by the copy of the old one', async () => {
		const world = agedWorld({
			...bridged(),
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
			{ ...bridged(), [SEARCH]: [searchHit(Q1, 3), errorBody(DB_ERROR)] },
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
