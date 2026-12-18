import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { ConfigError, HttpError, type StaleAnswerEvent } from '../../src/core/index';
import {
	createIdentityBridge,
	disambiguateIdentitySameNameWith,
	type IdentityBridgeConfig,
} from '../../src/identity/index';
import type { WikidataClient } from '../../src/wikidata/index';
import { expectNoUnhandledRejection } from '../core/helpers';
import {
	APPLE_ID,
	DAY_MS,
	MBID_A,
	Q1,
	SEARCH,
	SITELINKS_RETRY_PAUSE_MS,
	bridgedRoutes,
	createWorld,
	driven,
	searchHit,
	searchNone,
	shortLivedWorld,
	sitelinks,
	takeDown,
	type World,
} from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

describe('onStale', () => {
	const world = shortLivedWorld;

	it('names provider `identity`, kind `links`, the entry, its age and the failure, for both resolves', async () => {
		const routes = bridgedRoutes();
		const events: StaleAnswerEvent[] = [];
		const { bridge } = world(routes, { onStale: (event) => events.push(event) });
		await bridge.resolveArtistLinks(APPLE_ID);
		await bridge.resolveEntityLinks(Q1);
		vi.setSystemTime(Date.now() + DAY_MS);
		takeDown(routes);
		expect(await bridge.resolveArtistLinks(APPLE_ID)).toMatchObject({ stale: true });
		// The item's sitelinks read is retried once after its pause; the copy is that much older.
		expect(await driven(() => bridge.resolveEntityLinks(Q1))).toMatchObject({ stale: true });
		expect(events).toHaveLength(2);
		expect(events.map(({ provider, kind, ageMs }) => ({ provider, kind, ageMs }))).toEqual([
			{ provider: 'identity', kind: 'links', ageMs: DAY_MS },
			{ provider: 'identity', kind: 'links', ageMs: DAY_MS + SITELINKS_RETRY_PAUSE_MS },
		]);
		expect(events[0]?.key).toMatch(new RegExp(`^identity:links:v1:[^:]+:${APPLE_ID}$`));
		expect(events[1]?.key).toMatch(new RegExp(`^identity:links-qid:v1:[^:]+:${Q1}$`));
		expect(events.every((event) => event.error instanceof HttpError)).toBe(true);
	});

	it('a callback that throws or rejects changes nothing and leaves no rejection behind', async () => {
		// A plain function: a `vi.fn` wrapper would handle the rejection itself.
		for (const onStale of [
			() => {
				throw new Error('synthetic');
			},
			() => Promise.reject(new Error('synthetic')),
		]) {
			await expectNoUnhandledRejection(async () => {
				const routes = bridgedRoutes();
				const { bridge } = world(routes, { onStale });
				await bridge.resolveArtistLinks(APPLE_ID);
				vi.setSystemTime(Date.now() + DAY_MS);
				takeDown(routes);
				expect(await bridge.resolveArtistLinks(APPLE_ID)).toMatchObject({
					status: 'found',
					stale: true,
				});
			});
		}
	});

	it("is not called under 'never', where no stored copy answers", async () => {
		const routes = bridgedRoutes();
		const onStale = vi.fn();
		const { bridge } = world(routes, { onStale, staleOnError: 'never' });
		await bridge.resolveArtistLinks(APPLE_ID);
		vi.setSystemTime(Date.now() + DAY_MS);
		takeDown(routes);
		expect((await bridge.resolveArtistLinks(APPLE_ID)).status).toBe('failed');
		expect(onStale).not.toHaveBeenCalled();
	});

	it('anything but a function is a ConfigError', () => {
		expect(() => createWorld({}, { bridge: { onStale: 5 as never } })).toThrow(
			'identity: `onStale` must be a function.',
		);
	});
});

describe('a lifetime of 0: resolved every call, never stored', () => {
	it('`linksMs: 0` stores no links entry', async () => {
		const world = createWorld(bridgedRoutes(), { wikidataCache: false, bridge: { ttl: { linksMs: 0 } } });
		await world.bridge.resolveArtistLinks(APPLE_ID);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(world.count('search:')).toBe(2);
		// The recording cache lists every fetched key; none of them is kept.
		for (const key of world.writtenKeys('identity:links')) {
			expect(await world.cache.peek(key)).toBeNull();
		}
		expect(world.writtenKeys('identity:links')).toHaveLength(2);
	});

	it('`nameMatchMs: 0` is accepted; null, a negative or an infinite lifetime is a ConfigError', () => {
		expect(() =>
			createWorld({}, { bridge: { ttl: { nameMatchMs: 0, linksMs: 0, maxStaleMs: 0 } } }),
		).not.toThrow();
		for (const field of ['linksMs', 'nameMatchMs', 'maxStaleMs']) {
			for (const value of [null, -1, Number.POSITIVE_INFINITY, '1']) {
				expect(() => createWorld({}, { bridge: { ttl: { [field]: value as number } } })).toThrow(
					new RegExp(`^identity: \`ttl\\.${field}\` must`),
				);
			}
		}
	});
});

describe('the parts of a resolve never take an old copy from the Wikidata client', () => {
	it("every Wikidata read of a resolve and of the titles asks with staleOnError 'never'", async () => {
		const world = createWorld(bridgedRoutes());
		await world.bridge.resolveArtistLinks(APPLE_ID, { refresh: true });
		await world.bridge.resolveEntityLinks(Q1, { refresh: true });
		await world.bridge.getArticleTitles(APPLE_ID, { refresh: true });
		await world.bridge.getEntityArticleTitles(Q1, { refresh: true });
		expect(world.wikidataReads.length).toBeGreaterThan(4);
		for (const { options } of world.wikidataReads) {
			expect(options).toMatchObject({ staleOnError: 'never' });
		}
	});

	it("findEntityByAppleId and disambiguateSameName keep the Wikidata client's own mode", async () => {
		const world = createWorld(bridgedRoutes());
		await world.bridge.findEntityByAppleId(APPLE_ID);
		await world.bridge.disambiguateSameName([
			{ name: 'Example', appleArtistId: APPLE_ID },
			{ name: 'Example', appleArtistId: '1000000002' },
		]);
		expect(world.wikidataReads.length).toBeGreaterThan(0);
		for (const { options } of world.wikidataReads) {
			expect(options).not.toHaveProperty('staleOnError');
		}
	});
});

describe("the MBID of an item without a P434 is looked up under 'when-unbridged-or-no-mbid' only", () => {
	function noP434(): World {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 3),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		world.musicbrainz.onLookup = () => [MBID_A];
		return world;
	}

	it("'when-unbridged' does not ask MusicBrainz for an item the search found", async () => {
		const world = noP434();
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		expect(result).toMatchObject({ status: 'found', links: { qid: Q1, mbid: null } });
		expect(world.musicbrainz.lookups).toEqual([]);
	});

	it("'when-unbridged-or-no-mbid' does, also after a 'when-unbridged' resolve of the same id", async () => {
		const world = noP434();
		await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		const filled = await world.bridge.resolveArtistLinks(APPLE_ID, {
			musicBrainzMode: 'when-unbridged-or-no-mbid',
		});
		expect(filled).toMatchObject({ status: 'found', links: { qid: Q1, mbid: MBID_A } });
		expect(world.musicbrainz.lookups).toHaveLength(1);
	});

	it("both store the MBID of an item the search names only after a stored 'none'", async () => {
		const world = noP434();
		world.routes[SEARCH] = [searchNone(), searchHit(Q1, 3)];
		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'none' });
		// The search answers anew while the bridge still holds its "none".
		await world.bridge.getArticleTitles(APPLE_ID, { refresh: true });
		for (const musicBrainzMode of ['when-unbridged', 'when-unbridged-or-no-mbid'] as const) {
			await expect(
				world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode }),
			).resolves.toMatchObject({
				status: 'found',
				partial: false,
				links: { qid: Q1, mbid: MBID_A, matchedBy: 'apple-id' },
			});
		}
		expect(world.musicbrainz.lookups).toHaveLength(1);
	});
});

describe('renamed and checked options', () => {
	it('`musicBrainz` names the client; the old `musicbrainz` field is refused', () => {
		const wikidata = {
			findEntityByExternalId: async () => null,
		} as unknown as IdentityBridgeConfig['wikidata'];
		expect(() => createIdentityBridge({ wikidata, musicbrainz: {} } as never)).toThrow(ConfigError);
		expect(() => createIdentityBridge({ wikidata, musicbrainz: {} } as never)).toThrow(
			'identity: unknown option `musicbrainz`',
		);
	});

	it('`musicBrainzMode` is the per-call mode', async () => {
		const world = createWorld({}, { musicbrainz: false });
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' }),
		).rejects.toThrow(
			'identity: this `musicBrainzMode` needs a bridge created with a `musicBrainz` client.',
		);
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'sometimes' as never }),
		).rejects.toThrow(
			'identity: `musicBrainzMode` must be "off", "when-unbridged" or "when-unbridged-or-no-mbid".',
		);
	});

	it('an optional field given as undefined is "not given"; null is refused', () => {
		const wikidata = {
			findEntityByExternalId: async () => null,
		} as unknown as IdentityBridgeConfig['wikidata'];
		expect(() =>
			createIdentityBridge({
				wikidata,
				musicBrainz: undefined,
				cache: undefined,
				logger: undefined,
				languages: undefined,
				homeWikiByCountry: undefined,
				appleStorefronts: undefined,
				ttl: { linksMs: undefined },
				staleOnError: undefined,
				onStale: undefined,
			}),
		).not.toThrow();
		expect(() => createIdentityBridge({ wikidata, ttl: null } as never)).toThrow(ConfigError);
	});

	it("the bridge's disambiguateSameName refuses an option it does not read, like the helper", async () => {
		const wikidata = {
			findEntityByExternalId: async () => {
				throw new Error('no search expected');
			},
		} as unknown as WikidataClient;
		const bridge = createIdentityBridge({ wikidata });
		const artists = [
			{ name: 'A', appleArtistId: '1' },
			{ name: 'A', appleArtistId: '2' },
		];
		await expect(
			bridge.disambiguateSameName(artists, { dropUnresolve: () => true } as never),
		).rejects.toThrow(
			'identity: unknown option `dropUnresolve`; the options are dropUnresolved, priority, refresh, ticket, maxQueueMs.',
		);
		for (const options of [null, 5, []]) {
			await expect(bridge.disambiguateSameName(artists, options as never)).rejects.toThrow(TypeError);
		}
		await expect(
			bridge.disambiguateSameName([{ name: 'A' }], {
				dropUnresolved: undefined,
				priority: 'low',
				refresh: false,
				ticket: undefined,
				maxQueueMs: undefined,
			}),
		).resolves.toEqual([{ name: 'A' }]);
	});

	it('disambiguateIdentitySameNameWith refuses an option it does not read, with TypeError', async () => {
		const lookup = async () => null;
		const artists = [{ name: 'A' }, { name: 'A' }];
		await expect(
			disambiguateIdentitySameNameWith(artists, lookup, { dropUnresolve: () => true } as never),
		).rejects.toThrow('identity: unknown option `dropUnresolve`; the options are dropUnresolved.');
		await expect(disambiguateIdentitySameNameWith(artists, lookup, null as never)).rejects.toThrow(
			TypeError,
		);
		await expect(
			disambiguateIdentitySameNameWith(artists, lookup, { dropUnresolved: undefined }),
		).resolves.toEqual(artists);
		expectTypeOf(await disambiguateIdentitySameNameWith(artists, lookup)).toEqualTypeOf<
			readonly { name: string }[]
		>();
	});
});
