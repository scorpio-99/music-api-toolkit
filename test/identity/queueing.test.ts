import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	StalledError,
	TimeoutError,
	createQueueTicket,
	isQueueTicket,
	type FetchResponseLike,
} from '../../src/core/internal';
import { createIdentityBridge, type IdentityBridge } from '../../src/identity/index';
import { createWikidataClient, type WikidataClient } from '../../src/wikidata/index';
import { createWikimediaClient, type WikimediaClient } from '../../src/wikimedia/index';
import { fakeResponse, type FakeResponseInit } from '../core/helpers';
import {
	APPLE_ID,
	DAY_MS,
	MBID_A,
	Q1,
	claimValues,
	claims,
	createWorld,
	searchCandidates,
	searchHit,
	searchNone,
	sitelinks,
} from './fixtures';

const SEARCH = `search:P2850=${APPLE_ID}`;
const NAME = 'Example Artist';
const START = Date.parse('2030-01-01T00:00:00Z');
const USER_AGENT = 'example-app/1.0 (https://example.org/contact)';
const silent = { debug: () => {}, warn: () => {} };

afterEach(() => {
	vi.useRealTimers();
});

/** The kind of a Wikidata request: `search`, `sitelinks`, `labels` or `claims:<property>`. */
function kindOf(url: string): string {
	const params = new URL(url).searchParams;
	const action = params.get('action');
	if (action === 'query') return 'search';
	if (action === 'wbgetentities') return params.get('props') ?? 'entities';
	if (action === 'wbgetclaims') return `claims:${params.get('property')}`;
	return action ?? 'unknown';
}

/** Every Apple id `100000000N` is bridged to `Q900000N`, which has an English article and no
 *  statements. */
function bridgedEverywhere(url: string): FakeResponseInit {
	const params = new URL(url).searchParams;
	const kind = kindOf(url);
	if (kind === 'search') {
		const id = (params.get('gsrsearch') ?? '').replace('haswbstatement:P2850=', '');
		return searchHit(`Q${Number(id) - 1000000001 + 9000001}`, 3);
	}
	if (kind === 'sitelinks') {
		const qid = params.get('ids') ?? '';
		return sitelinks(qid, { en: `Article ${qid}` });
	}
	if (kind.startsWith('claims:')) return claims(params.get('property') ?? '');
	return { status: 500, body: {} };
}

/**
 * A bridge over the real Wikimedia client with its SHIPPED limits (Action lane one request at
 * a time, 250 ms apart, 15 s timeout, the slow-request pause, the stall breaker) on fake timers.
 * `answer` returns `'hang'` for a request that is accepted and never answered.
 */
function shippedWorld(answer: (url: string) => FakeResponseInit | 'hang', latencyMs = 100) {
	vi.useFakeTimers();
	vi.setSystemTime(START);
	const sent: { kind: string; at: number }[] = [];
	const wikimedia = createWikimediaClient({
		userAgent: USER_AGENT,
		fetch: (url) => {
			sent.push({ kind: kindOf(url), at: Date.now() - START });
			const answered = answer(url);
			if (answered === 'hang') return new Promise<FetchResponseLike>(() => {});
			return new Promise((resolve) => {
				setTimeout(() => resolve(fakeResponse(answered)), latencyMs);
			});
		},
	});
	const wikidata = createWikidataClient({ wikimedia });
	const bridge = createIdentityBridge({ wikidata, logger: silent });
	return { wikimedia, bridge, sent };
}

/** Settles `promise` while the fake clock runs, and says when (ms since START). */
async function settledAt<T>(promise: Promise<T>, budgetMs: number): Promise<{ value: T; at: number }> {
	let at = -1;
	const timed = promise.then((value) => {
		at = Date.now() - START;
		return value;
	});
	await vi.advanceTimersByTimeAsync(budgetMs);
	return { value: await timed, at };
}

describe('the essential read goes first (Action lane, one request at a time)', () => {
	it('reads the sitelinks right after the search, before any claim', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 3),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: NAME }),
		});
		await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(world.sent.slice(0, 2)).toEqual([SEARCH, `sitelinks:${Q1}`]);
		expect(world.sent.slice(2).every((kind) => kind.startsWith('claims:'))).toBe(true);
	});

	it('fails a stalled Wikidata on the sitelinks alone: three requests, 35 s', async () => {
		const world = shippedWorld((url) => (kindOf(url) === 'search' ? searchHit(Q1, 3) : 'hang'), 150);
		const { value, at } = await settledAt(
			world.bridge.resolveArtistLinks(APPLE_ID, { priority: 'high' }),
			120_000,
		);
		expect(value.status).toBe('failed');
		// The search, the sitelinks and their one retry: no request goes to an optional read,
		// and the time is what the two timeouts and the slow-request pause between them take.
		expect(world.sent.map((request) => request.kind)).toEqual(['search', 'sitelinks', 'sitelinks']);
		expect(at).toBeLessThanOrEqual(35_300);
	});

	it('keeps the titles when only the claims stall: the breaker is spent on optional reads after the essential one', async () => {
		const world = shippedWorld((url) => {
			const kind = kindOf(url);
			if (kind === 'search') return searchHit(Q1, 3);
			if (kind === 'sitelinks') return sitelinks(Q1, { en: NAME });
			return 'hang';
		}, 150);
		const { value } = await settledAt(
			world.bridge.resolveArtistLinks(APPLE_ID, { priority: 'high' }),
			120_000,
		);
		expect(value).toMatchObject({
			status: 'found',
			partial: true,
			links: { wikidataQid: Q1, titles: { en: NAME } },
		});
		expect(world.sent.map((request) => request.kind).slice(0, 2)).toEqual(['search', 'sitelinks']);
	});
});

describe('a sitelinks read is not repeated when a second request cannot do better', () => {
	function failingSitelinks(error: unknown) {
		let reads = 0;
		const wikidata = {
			findEntityByExternalId: async () => null,
			getSitelinks: async () => {
				reads++;
				throw error;
			},
			getClaims: async () => [],
			getLabels: async () => ({}),
		} as unknown as WikidataClient;
		return { bridge: createIdentityBridge({ wikidata, logger: silent }), reads: () => reads };
	}

	it.each([
		['a lane the stall breaker closed', new StalledError('wikimedia: stalled', { retryAfterMs: 10_000 })],
		[
			'a request that spent its maxQueueMs waiting',
			new TimeoutError('wikimedia: request not sent within 1000 ms', {
				timeoutMs: 1_000,
				queued: true,
			}),
		],
	])('%s', async (_what, error) => {
		const world = failingSitelinks(error);
		const result = await world.bridge.resolveEntityLinks(Q1);
		expect(result).toMatchObject({ status: 'failed', error });
		expect(world.reads()).toBe(1);
	});

	it('repeats a sent request that timed out, once', async () => {
		vi.useFakeTimers();
		const world = failingSitelinks(new TimeoutError('wikimedia: no answer', { timeoutMs: 15_000 }));
		const pending = world.bridge.resolveEntityLinks(Q1);
		await vi.advanceTimersByTimeAsync(1_000);
		await expect(pending).resolves.toMatchObject({ status: 'failed' });
		expect(world.reads()).toBe(2);
	});
});

describe('one ticket and one queue bound per call', () => {
	/** The name route over the MusicBrainz route: every kind of read the bridge makes. */
	function everyRoute() {
		const world = createWorld({
			[SEARCH]: searchNone(),
			[`search:P434=${MBID_A}`]: searchNone(),
			[`names:${NAME}`]: searchCandidates({ id: Q1, label: NAME }),
			[`claims:${Q1}:P434`]: claimValues('P434', MBID_A),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: NAME }),
		});
		world.musicbrainz.onLookup = () => [MBID_A];
		return world;
	}
	const NAME_ROUTE = {
		musicBrainz: 'when-unbridged-or-no-mbid',
		allowNameMatch: true,
		artistName: NAME,
	} as const;

	function optionsOfEveryRead(world: ReturnType<typeof everyRoute>): Record<string, unknown>[] {
		return [
			...world.wikidataReads.map((read) => read.options as Record<string, unknown>),
			...world.musicbrainz.readOptions.map((options) => options as Record<string, unknown>),
		];
	}

	it('hands the same ticket of its own to every Wikidata and MusicBrainz read of a call', async () => {
		const world = everyRoute();
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, NAME_ROUTE);
		expect(result.links.matchedBy).toBe('name');
		const methods = new Set(world.wikidataReads.map((read) => read.method));
		expect([...methods].sort()).toEqual([
			'findEntityByExternalId',
			'getClaims',
			'getSitelinks',
			'searchEntities',
		]);
		expect(world.musicbrainz.readOptions).toHaveLength(2);
		const all = optionsOfEveryRead(world);
		const ticket = all[0]?.ticket;
		expect(isQueueTicket(ticket)).toBe(true);
		expect(all.every((options) => options.ticket === ticket)).toBe(true);

		const wikidataBefore = world.wikidataReads.length;
		const musicBrainzBefore = world.musicbrainz.readOptions.length;
		await world.bridge.resolveArtistLinks(APPLE_ID, { ...NAME_ROUTE, refresh: true });
		const second = [
			...world.wikidataReads
				.slice(wikidataBefore)
				.map((read) => read.options as Record<string, unknown>),
			...world.musicbrainz.readOptions
				.slice(musicBrainzBefore)
				.map((options) => options as Record<string, unknown>),
		];
		expect(second.length).toBeGreaterThan(0);
		const secondTicket = second[0]?.ticket;
		expect(isQueueTicket(secondTicket)).toBe(true);
		expect(secondTicket).not.toBe(ticket);
		expect(second.every((options) => options.ticket === secondTicket)).toBe(true);
	});

	it("takes the caller's ticket, priority and queue bound to every read, MusicBrainz included", async () => {
		const world = everyRoute();
		const ticket = createQueueTicket();
		await world.bridge.resolveArtistLinks(APPLE_ID, {
			...NAME_ROUTE,
			ticket,
			priority: 'high',
			maxQueueMs: 5_000,
		});
		const all = optionsOfEveryRead(world);
		expect(all.length).toBeGreaterThan(6);
		for (const options of all) {
			expect(options).toMatchObject({ ticket, priority: 'high', maxQueueMs: 5_000 });
		}
	});

	it('gives every other public read one ticket for the call', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 3),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: NAME, de: NAME }),
		});
		const ticket = createQueueTicket();
		await world.bridge.getArticleTitles(APPLE_ID, { ticket, maxQueueMs: false });
		await world.bridge.resolveEntityLinks(Q1, { ticket });
		await world.bridge.findEntityByAppleId(APPLE_ID, { ticket });
		await world.bridge.disambiguateSameName(
			[
				{ name: 'Nova', appleArtistId: APPLE_ID },
				{ name: 'Nova', appleArtistId: '1000000002' },
			],
			{ ticket },
		);
		expect(world.wikidataReads.length).toBeGreaterThan(5);
		for (const read of world.wikidataReads) expect(read.options).toMatchObject({ ticket });
		expect(world.wikidataReads[0]?.options).toMatchObject({ maxQueueMs: false });
	});

	it.each([
		['a ticket that is no ticket', { ticket: { kind: 'other' } }, TypeError],
		['maxQueueMs 0', { maxQueueMs: 0 }, RangeError],
		['a negative maxQueueMs', { maxQueueMs: -1 }, RangeError],
		['maxQueueMs NaN', { maxQueueMs: Number.NaN }, RangeError],
		['maxQueueMs true', { maxQueueMs: true }, RangeError],
		['maxQueueMs null', { maxQueueMs: null }, RangeError],
		['maxQueueMs as a string', { maxQueueMs: '1000' }, RangeError],
	])('refuses %s on every public read, before any request', async (_what, given, kind) => {
		const world = createWorld({ [SEARCH]: searchHit(Q1, 3) });
		const options = given as never;
		const calls: (() => Promise<unknown>)[] = [
			() => world.bridge.resolveArtistLinks(APPLE_ID, options),
			() => world.bridge.resolveEntityLinks(Q1, options),
			() => world.bridge.getArticleTitles(APPLE_ID, options),
			() => world.bridge.findEntityByAppleId(APPLE_ID, options),
			() =>
				world.bridge.disambiguateSameName(
					[
						{ name: 'Nova', appleArtistId: APPLE_ID },
						{ name: 'Nova', appleArtistId: '1000000002' },
					],
					options,
				),
		];
		for (const call of calls) await expect(call()).rejects.toBeInstanceOf(kind);
		expect(world.sent).toEqual([]);
	});

	it('bounds the time a request of the call waits for its turn, and does not queue it a second time', async () => {
		const world = shippedWorld(() => 'hang');
		// The Action lane is busy with a request that is never answered.
		const blocker = world.wikimedia
			.action('www.wikidata.org', { action: 'query', list: 'x' })
			.catch(() => null);
		const { value, at } = await settledAt(
			world.bridge.resolveEntityLinks(Q1, { maxQueueMs: 1_000 }),
			2_000,
		);
		expect(value.status).toBe('failed');
		expect(value.error).toBeInstanceOf(TimeoutError);
		expect((value.error as TimeoutError).queued).toBe(true);
		expect(at).toBeLessThan(1_500);
		// Nothing of the call was sent: the one request on the wire is the blocker.
		expect(world.sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(20_000);
		await blocker;
	});
});

describe('calls issued together', () => {
	it('finish one after the other instead of all in the last stretch', async () => {
		const world = shippedWorld(bridgedEverywhere);
		const finished: number[] = [];
		const calls = Array.from({ length: 10 }, (_, index) =>
			world.bridge.resolveArtistLinks(String(1000000001 + index)).then((result) => {
				finished.push(Date.now() - START);
				return result;
			}),
		);
		await vi.advanceTimersByTimeAsync(60_000);
		const results = await Promise.all(calls);
		expect(results.every((result) => result.status === 'found')).toBe(true);
		finished.sort((a, b) => a - b);
		// Seven requests 250 ms apart: the first call is done within its own turns. Interleaved
		// request by request, it would end near the last one, after the 70 requests of all ten.
		expect(finished[0]).toBeLessThan(3_000);
		expect(finished[9]).toBeGreaterThan(15_000);
	});
});

describe('the default cache', () => {
	it('keeps a stored result for as long as ttl.maxStaleMs lets it answer a failure', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(START);
		let down = false;
		const wikimedia: WikimediaClient = createWikimediaClient({
			userAgent: USER_AGENT,
			limits: { minIntervalMs: 0, requestsPerSecond: false, requestsPerMinute: false },
			slowRequest: false,
			fetch: async (url) => fakeResponse(down ? { status: 500, body: {} } : bridgedEverywhere(url)),
		});
		// No cache of its own for the Wikidata client: every resolve below reaches the network.
		const wikidata = createWikidataClient({ wikimedia, cache: false });
		const bridge: IdentityBridge = createIdentityBridge({
			wikidata,
			logger: silent,
			ttl: { maxStaleMs: 60 * DAY_MS },
		});
		await expect(bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'found' });
		down = true;
		vi.setSystemTime(START + 45 * DAY_MS);
		await expect(bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({
			status: 'found',
			stale: true,
			links: { wikidataQid: Q1 },
		});
	});

	it('names the bridge when the given cache is no cache', () => {
		let caught: unknown;
		try {
			createIdentityBridge({
				wikidata: { findEntityByExternalId: async () => null } as unknown as WikidataClient,
				cache: {} as never,
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(ConfigError);
		expect(caught).toMatchObject({ provider: 'identity' });
		expect((caught as Error).message).toMatch(/^identity: /);
	});
});
