import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, HttpError, createMemoryCache, type StaleAnswerEvent } from '../../src/core/index';
import { createWikidataClient, type WikidataClientConfig } from '../../src/wikidata/index';
import { createWikimediaClient } from '../../src/wikimedia/index';
import { fakeResponse, type FakeResponseInit } from '../core/helpers';
import {
	TEST_USER_AGENT,
	claims,
	entities,
	rankedClaim,
	rejectionOf,
	searchHit,
	sitelinksOf,
} from './helpers';

const DAY = 24 * 60 * 60 * 1000;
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
		cache: createMemoryCache({ maxStaleMs: 365 * DAY }),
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
		vi.setSystemTime(Date.now() + 8 * DAY);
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
		vi.setSystemTime(Date.now() + 8 * DAY);
		takeDown();
		expect(await wikidata.getClaims(Q, 'P434')).toEqual(fresh.claims);
		expect(await wikidata.findEntityByExternalId('P2850', '1000000001')).toEqual(fresh.match);
		expect(await wikidata.getSitelinks([Q], { languages: ['en'] })).toEqual(fresh.sitelinks);
		expect(events).toHaveLength(3);
		expect(events.every((event) => event.ageMs === 8 * DAY && event.error instanceof HttpError)).toBe(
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
			ttl: { maxStaleMs: 9 * DAY },
		});
		expect(await wikidata.getClaims(EMPTY, 'P434')).toEqual([]);
		await wikidata.getClaims(Q, 'P434');
		vi.setSystemTime(Date.now() + 8 * DAY);
		takeDown();
		expect(await rejectionOf(wikidata.getClaims(EMPTY, 'P434'))).toBeInstanceOf(HttpError);
		expect(await wikidata.getClaims(Q, 'P434')).toHaveLength(1);
		vi.setSystemTime(Date.now() + DAY + 1);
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
});
