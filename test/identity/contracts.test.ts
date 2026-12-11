import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, MusicApiError, isParseError } from '../../src/core/index';
import { createIdentityBridge, type IdentityBridgeConfig } from '../../src/identity/index';
import { hostOfError } from '../../src/identity/log';
import {
	APPLE_ID,
	BY_NAME,
	DAY_MS,
	DB_ERROR,
	Q1,
	Q2,
	SEARCH,
	agedWorld,
	bridgedRoutes,
	createWorld,
	errorBody,
	matchable,
	rejectionOf,
	searchHit,
	searchNone,
} from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

describe('results are frozen', () => {
	it('hands out links a caller cannot change, so the next caller gets what was stored', async () => {
		const world = createWorld(bridgedRoutes());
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
		const world = agedWorld({ [SEARCH]: [searchHit(Q1, 3), errorBody(DB_ERROR)], ...bridgedRoutes() });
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
		// Only an integer past 2^53 is told to come as a string; a fraction or a sign is no id.
		for (const id of [2 ** 53, 1e21]) {
			await expect(world.bridge.resolveArtistLinks(id)).rejects.toThrow('must be passed as a string');
		}
		for (const id of [1.5, -1, -(2 ** 60), Number.NaN, Number.POSITIVE_INFINITY]) {
			await expect(world.bridge.resolveArtistLinks(id)).rejects.toThrow(
				'identity: an Apple Music artist id consists of digits only.',
			);
		}
		await expect(world.bridge.resolveArtistLinks('9007199254740993')).resolves.toMatchObject({
			status: 'none',
		});
		expect(world.sent).toEqual(['search:P2850=9007199254740993']);
	});

	it('reads only own entries: an edition named "constructor" is no title', async () => {
		const world = createWorld(bridgedRoutes(), { bridge: { languages: ['en', 'constructor'] } });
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
