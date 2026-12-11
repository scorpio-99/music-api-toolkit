import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	HttpError,
	NetworkError,
	createMemoryCache,
	type StaleAnswerEvent,
} from '../../src/core/index';
import { createWikidataClient, type WikidataClientConfig } from '../../src/wikidata/index';
import { createWikimediaClient, type WikimediaClient } from '../../src/wikimedia/index';
import { DAY_MS, fakeResponse, type FakeResponseInit } from '../core/helpers';
import {
	TEST_USER_AGENT,
	claims,
	entities,
	labelsOf,
	rankedClaim,
	rejectionOf,
	searchHit,
	searchNone,
	sitelinksOf,
} from './helpers';

const Q = 'Q9000001';
const EMPTY = 'Q9000002';

afterEach(() => {
	vi.useRealTimers();
});

/** A client whose network answers from a table until it is taken down (HTTP 500 from then on). */
function world(config: Partial<WikidataClientConfig> = {}) {
	vi.useFakeTimers({ toFake: ['Date'] });
	let down = false;
	const events: StaleAnswerEvent[] = [];
	function answer(params: URLSearchParams): FakeResponseInit {
		if (down) return { status: 500, body: {} };
		if (params.get('action') === 'query') return searchHit(Q, 3);
		if (params.get('action') === 'wbgetentities')
			return entities({ [Q]: sitelinksOf({ enwiki: 'Example' }) });
		if (params.get('entity') === EMPTY) return claims('P434');
		return claims('P434', rankedClaim('value-a'));
	}
	const wikimedia = createWikimediaClient({
		userAgent: TEST_USER_AGENT,
		limits: { minIntervalMs: 0, requestsPerSecond: false },
		slowRequest: false,
		fetch: async (url) => fakeResponse(answer(new URL(url).searchParams)),
	});
	const wikidata = createWikidataClient({
		wikimedia,
		cache: createMemoryCache({ maxStaleMs: 365 * DAY_MS }),
		onStale: (event) => events.push(event),
		...config,
	});
	return {
		wikidata,
		events,
		takeDown: () => {
			down = true;
		},
	};
}

describe('wikidata staleOnError', () => {
	it("defaults to 'never': a failed read rejects although an older copy is stored", async () => {
		const { wikidata, events, takeDown } = world();
		await wikidata.getClaims(Q, 'P434');
		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		takeDown();
		expect(await rejectionOf(wikidata.getClaims(Q, 'P434'))).toBeInstanceOf(HttpError);
		expect(events).toEqual([]);
	});

	it("'reads': every cached read is answered from its older copy and reported; a refresh surfaces", async () => {
		const { wikidata, events, takeDown } = world({ staleOnError: 'reads' });
		const fresh = {
			claims: await wikidata.getClaims(Q, 'P434'),
			match: await wikidata.findEntityByExternalId('P2850', '1000000001'),
			sitelinks: await wikidata.getSitelinks([Q], { languages: ['en'] }),
		};
		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		takeDown();
		expect(await wikidata.getClaims(Q, 'P434')).toEqual(fresh.claims);
		expect(await wikidata.findEntityByExternalId('P2850', '1000000001')).toEqual(fresh.match);
		expect(await wikidata.getSitelinks([Q], { languages: ['en'] })).toEqual(fresh.sitelinks);
		expect(events).toHaveLength(3);
		expect(events.every((event) => event.ageMs === 8 * DAY_MS && event.error instanceof HttpError)).toBe(
			true,
		);
		expect(events.every((event) => event.key.startsWith('wikidata:'))).toBe(true);
		expect(await rejectionOf(wikidata.getClaims(Q, 'P434', { refresh: true }))).toBeInstanceOf(HttpError);
	});

	it("'reads-and-refresh': a failed refresh is answered from the stored copy", async () => {
		const { wikidata, events, takeDown } = world({ staleOnError: 'reads-and-refresh' });
		const fresh = await wikidata.getClaims(Q, 'P434');
		takeDown();
		expect(await wikidata.getClaims(Q, 'P434', { refresh: true })).toEqual(fresh);
		expect(events).toHaveLength(1);
	});

	it('never answers from a stored miss, and never past ttl.maxStaleMs', async () => {
		const { wikidata, takeDown } = world({
			staleOnError: 'reads-and-refresh',
			ttl: { maxStaleMs: 9 * DAY_MS },
		});
		expect(await wikidata.getClaims(EMPTY, 'P434')).toEqual([]);
		await wikidata.getClaims(Q, 'P434');
		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		takeDown();
		expect(await rejectionOf(wikidata.getClaims(EMPTY, 'P434'))).toBeInstanceOf(HttpError);
		expect(await wikidata.getClaims(Q, 'P434')).toHaveLength(1);
		vi.setSystemTime(Date.now() + DAY_MS + 1);
		expect(await rejectionOf(wikidata.getClaims(Q, 'P434'))).toBeInstanceOf(HttpError);
	});

	it('answers from a copy up to 30 days old by default, and not a millisecond older', async () => {
		const { wikidata, takeDown } = world({ staleOnError: 'reads' });
		await wikidata.getClaims(Q, 'P434');
		vi.setSystemTime(Date.now() + 30 * DAY_MS);
		takeDown();
		expect(await wikidata.getClaims(Q, 'P434')).toHaveLength(1);
		vi.setSystemTime(Date.now() + 1);
		expect(await rejectionOf(wikidata.getClaims(Q, 'P434'))).toBeInstanceOf(HttpError);
	});

	it('refuses an unknown mode, an onStale that is no function and a negative bound', () => {
		const wikimedia = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: async () => fakeResponse({}),
		});
		const create = (extra: object) => () => createWikidataClient({ wikimedia, ...extra });
		expect(create({ staleOnError: 'refresh' })).toThrow(
			"wikidata: `staleOnError` must be 'never', 'reads' or 'reads-and-refresh', got \"refresh\".",
		);
		expect(create({ onStale: true })).toThrow(ConfigError);
		expect(create({ ttl: { maxStaleMs: -1 } })).toThrow(ConfigError);
		expect(create({ ttl: { maxStaleMs: 0 }, staleOnError: 'reads' })).not.toThrow();
	});

	it('never answers from any kind of stored miss: no titles, no item, no search hit, no genre', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		let down = false;
		const events: StaleAnswerEvent[] = [];
		function answer(params: URLSearchParams): FakeResponseInit {
			if (down) return { status: 500, body: {} };
			if (params.get('action') === 'query') return searchNone();
			if (params.get('action') === 'wbgetclaims') return claims('P136');
			// Q is an item without a Wikipedia article, EMPTY does not exist.
			return entities({ [Q]: { sitelinks: {} }, [EMPTY]: null });
		}
		const wikimedia = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			limits: { minIntervalMs: 0, requestsPerSecond: false },
			slowRequest: false,
			fetch: async (url) => fakeResponse(answer(new URL(url).searchParams)),
		});
		const wikidata = createWikidataClient({
			wikimedia,
			staleOnError: 'reads-and-refresh',
			onStale: (event) => events.push(event),
		});
		const reads: [string, () => Promise<unknown>][] = [
			['no titles', () => wikidata.getSitelinks([Q], { languages: ['en'] })],
			['no item', () => wikidata.getSitelinks([EMPTY], { languages: ['en'] })],
			['no search hit', () => wikidata.findEntityByExternalId('P2850', '1000000001')],
			['no genre', () => wikidata.getGenres(Q, { languages: ['en'] })],
		];
		for (const [, read] of reads) await read();
		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		down = true;
		for (const [name, read] of reads) {
			expect(await rejectionOf(read()), name).toBeInstanceOf(HttpError);
		}
		expect(events).toEqual([]);
	});
});

/** A Wikidata client over a hand-written Wikimedia stand-in: genre P136 → Q11399 "rock". */
function assembled(config: Partial<WikidataClientConfig> = {}) {
	vi.useFakeTimers({ toFake: ['Date'] });
	let down = false;
	const events: StaleAnswerEvent[] = [];
	const sent: string[] = [];
	function answer(params: Record<string, string>): unknown {
		sent.push(params.action as string);
		if (down) throw new NetworkError('wikimedia: down');
		if (params.action === 'wbgetclaims') {
			return { claims: { P136: [rankedClaim({ id: 'Q11399' })] } };
		}
		const byId: Record<string, unknown> = {};
		for (const id of (params.ids as string).split('|')) {
			byId[id] = { id, ...labelsOf({ en: `label ${id}` }) };
		}
		return { entities: byId };
	}
	const wikimedia: WikimediaClient = {
		action: async <T>(_host: string, params: Record<string, string>): Promise<T> => answer(params) as T,
		getJson: async () => null,
	};
	const cache = createMemoryCache({ maxStaleMs: 365 * DAY_MS });
	const wikidata = createWikidataClient({
		wikimedia,
		cache,
		staleOnError: 'reads',
		onStale: (event) => events.push(event),
		...config,
	});
	return {
		wikidata,
		cache,
		events,
		sent,
		takeDown: () => {
			down = true;
		},
	};
}

describe('wikidata staleOnError: assembled results and batches', () => {
	it('a genre list is answered from ITS OWN older copy, never re-assembled fresh from old parts', async () => {
		const { wikidata, cache, events, takeDown } = assembled();
		const fresh = await wikidata.getGenres(Q, { languages: ['en'] });
		expect(fresh).toEqual([{ qid: 'Q11399', label: 'label Q11399' }]);
		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		takeDown();

		expect(await wikidata.getGenres(Q, { languages: ['en'] })).toEqual(fresh);
		// One stale answer, the genre list's own, with its own age: the claims and labels it
		// was built from were not answered from their copies.
		expect(events.map((event) => [event.key, event.ageMs])).toEqual([
			[`wikidata:genres:v1:en:8:${Q}`, 8 * DAY_MS],
		]);
		// Not stored again as a fresh value: the entry keeps its age.
		expect((await cache.peek(`wikidata:genres:v1:en:8:${Q}`))?.ageMs).toBe(8 * DAY_MS);
	});

	it("under 'never' an outage still rejects the genre list", async () => {
		const { wikidata, events, takeDown } = assembled({ staleOnError: 'never' });
		await wikidata.getGenres(Q, { languages: ['en'] });
		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		takeDown();
		expect(await rejectionOf(wikidata.getGenres(Q, { languages: ['en'] }))).toBeInstanceOf(NetworkError);
		expect(events).toEqual([]);
	});

	it('a batch that rejects reports none of the stale answers its caller never received', async () => {
		const { wikidata, events, takeDown } = assembled();
		await wikidata.getLabels(['Q1'], { languages: ['en'] });
		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		takeDown();
		// Q1 has an older copy, Q2 has none: the call rejects as a whole.
		expect(await rejectionOf(wikidata.getLabels(['Q1', 'Q2'], { languages: ['en'] }))).toBeInstanceOf(
			NetworkError,
		);
		expect(events).toEqual([]);
		// A batch that resolves reports each stale answer once.
		expect(await wikidata.getLabels(['Q1'], { languages: ['en'] })).toEqual({ Q1: 'label Q1' });
		expect(events.map((event) => event.key)).toEqual(['wikidata:label:v1:en,mul:Q1']);
	});
});

describe('wikidata staleOnError per read', () => {
	it("a read's own mode replaces the client's, both ways", async () => {
		const never = world();
		const claims = await never.wikidata.getClaims(Q, 'P434');
		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		never.takeDown();
		expect(await never.wikidata.getClaims(Q, 'P434', { staleOnError: 'reads' })).toEqual(claims);
		expect(never.events).toHaveLength(1);

		const reads = world({ staleOnError: 'reads' });
		await reads.wikidata.getClaims(Q, 'P434');
		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		reads.takeDown();
		expect(
			await rejectionOf(reads.wikidata.getClaims(Q, 'P434', { staleOnError: 'never' })),
		).toBeInstanceOf(HttpError);
		expect(reads.events).toEqual([]);
	});

	it('refuses a mode that is none with TypeError, before any request', async () => {
		const { wikidata } = world();
		for (const staleOnError of ['always', null, true]) {
			expect(
				await rejectionOf(wikidata.getClaims(Q, 'P434', { staleOnError: staleOnError as never })),
			).toBeInstanceOf(TypeError);
		}
	});

	it("the parts of a genre list are read under 'never' whatever the read asks for", async () => {
		const { wikidata, events, takeDown } = assembled();
		await wikidata.getClaims(Q, 'P136');
		await wikidata.getLabels(['Q11399'], { languages: ['en'] });
		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		takeDown();
		// No genre list of its own is stored: the parts' copies must not build one.
		expect(
			await rejectionOf(wikidata.getGenres(Q, { languages: ['en'], staleOnError: 'reads' })),
		).toBeInstanceOf(NetworkError);
		expect(events).toEqual([]);
	});

	it('names the module and the kind of read in every event', async () => {
		const { wikidata, events, takeDown } = world({ staleOnError: 'reads' });
		await wikidata.getClaims(Q, 'P434');
		await wikidata.findEntityByExternalId('P2850', '1000000001');
		await wikidata.getSitelinks([Q], { languages: ['en'] });
		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		takeDown();
		await wikidata.getClaims(Q, 'P434');
		await wikidata.findEntityByExternalId('P2850', '1000000001');
		await wikidata.getSitelinks([Q], { languages: ['en'] });
		expect(events.map(({ provider, kind }) => [provider, kind])).toEqual([
			['wikidata', 'claims'],
			['wikidata', 'external-id'],
			['wikidata', 'sitelinks'],
		]);
	});
});
