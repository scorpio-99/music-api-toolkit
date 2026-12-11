import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError, createMemoryCache, createQueueTicket, type Cache } from '../../src/core/index';
import { createWikidataClient, type WikidataClient } from '../../src/wikidata/index';
import type { WikimediaClient, WikimediaReadOptions } from '../../src/wikimedia/index';
import type { FakeResponseInit } from '../core/helpers';
import {
	claims,
	createHarness,
	entities,
	labelsOf,
	rankedClaim,
	rejectionOf,
	searchHit,
	searchNone,
	sitelinksOf,
} from './helpers';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const QID = 'Q9000001';
const GENRE = 'Q9100001';
const APPLE_ID = '1000000001';
const MBID = '00000000-0000-4000-8000-00000000000a';

afterEach(() => {
	vi.useRealTimers();
});

/** One answer per request kind; `down` turns every answer into HTTP 500. */
function world(options: { cache?: Cache; ttlMs?: number } = {}) {
	const state = { down: false, empty: false };
	const harness = createHarness(
		(params): FakeResponseInit => {
			if (state.down) return { status: 500, body: {} };
			const action = params.get('action');
			if (action === 'query') return state.empty ? searchNone() : searchHit(QID, 5);
			if (action === 'wbgetclaims') {
				const property = params.get('property') ?? '';
				if (state.empty) return claims(property);
				return claims(property, rankedClaim(property === 'P136' ? { id: GENRE } : MBID));
			}
			const ids = (params.get('ids') ?? '').split('|');
			const entity =
				params.get('props') === 'labels'
					? labelsOf({ en: 'Example label' })
					: sitelinksOf(state.empty ? {} : { enwiki: 'Example Artist' });
			return entities(Object.fromEntries(ids.map((id) => [id, entity])));
		},
		{
			cache: options.cache,
			ttl: options.ttlMs === undefined ? undefined : { readsMs: options.ttlMs },
		},
	);
	return { ...harness, state };
}

type Read = [title: string, read: (wikidata: WikidataClient, refresh?: boolean) => Promise<unknown>];

const CACHED_READS: Read[] = [
	[
		'findEntityByExternalId',
		(wikidata, refresh) => wikidata.findEntityByExternalId('P2850', APPLE_ID, { refresh }),
	],
	['getClaims', (wikidata, refresh) => wikidata.getClaims(QID, 'P434', { refresh })],
	['getSitelinks', (wikidata, refresh) => wikidata.getSitelinks([QID], { languages: ['en'], refresh })],
	['getLabels', (wikidata, refresh) => wikidata.getLabels([QID], { languages: ['en'], refresh })],
	['getGenres', (wikidata, refresh) => wikidata.getGenres(QID, { languages: ['en'], refresh })],
];

describe('a read that fails is never answered from a stored copy', () => {
	it.each(CACHED_READS)('%s rejects past the lifetime of its entry', async (_title, read) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		// A cache that keeps copies for a year: the fallback this module must not use.
		const cache = createMemoryCache({ maxStaleMs: 365 * DAY_MS });
		const { wikidata, requests, state } = world({ cache, ttlMs: HOUR_MS });

		const first = await read(wikidata);
		const sent = requests.length;
		expect(sent).toBeGreaterThan(0);

		vi.setSystemTime(Date.now() + 3 * DAY_MS);
		state.down = true;
		const error = await rejectionOf(read(wikidata));
		expect(error).toBeInstanceOf(HttpError);
		expect(error).toMatchObject({ status: 500 });
		expect(requests.length).toBeGreaterThan(sent);
		// And again: no copy is held back to answer the re-reads of an outage either.
		expect(await rejectionOf(read(wikidata))).toBeInstanceOf(HttpError);

		// The outage over, the source answers again.
		state.down = false;
		expect(await read(wikidata)).toEqual(first);
	});

	it.each(CACHED_READS)('%s rejects for a stored empty answer as well', async (_title, read) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const cache = createMemoryCache({ maxStaleMs: 365 * DAY_MS });
		const { wikidata, state } = world({ cache, ttlMs: HOUR_MS });
		state.empty = true;
		await read(wikidata);

		vi.setSystemTime(Date.now() + 3 * DAY_MS);
		state.down = true;
		expect(await rejectionOf(read(wikidata))).toBeInstanceOf(HttpError);
	});

	it('rejects a batch as a whole when one of its ids has only an expired copy', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const cache = createMemoryCache({ maxStaleMs: 365 * DAY_MS });
		const { wikidata, state } = world({ cache, ttlMs: HOUR_MS });
		await wikidata.getSitelinks([QID], { languages: ['en'] });

		vi.setSystemTime(Date.now() + 2 * HOUR_MS);
		state.down = true;
		expect(
			await rejectionOf(wikidata.getSitelinks([QID, 'Q9000002'], { languages: ['en'] })),
		).toBeInstanceOf(HttpError);
	});

	it('still answers from the stored copy within its lifetime, without a request', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const { wikidata, requests, state } = world({ ttlMs: HOUR_MS });
		for (const [, read] of CACHED_READS) await read(wikidata);
		const sent = requests.length;

		vi.setSystemTime(Date.now() + HOUR_MS - 1);
		state.down = true;
		for (const [, read] of CACHED_READS) await read(wikidata);
		expect(requests).toHaveLength(sent);
	});
});

describe('refresh', () => {
	it.each(CACHED_READS)('%s asks the network although its entry is fresh', async (_title, read) => {
		const { wikidata, requests } = world();
		await read(wikidata);
		const sent = requests.length;
		await read(wikidata);
		expect(requests).toHaveLength(sent);

		await read(wikidata, true);
		expect(requests.length).toBeGreaterThan(sent);
	});

	it.each(CACHED_READS)('%s lets the failure surface, fresh entry or not', async (_title, read) => {
		const { wikidata, state } = world();
		await read(wikidata);
		state.down = true;
		const error = await rejectionOf(read(wikidata, true));
		expect(error).toBeInstanceOf(HttpError);
		expect(error).toMatchObject({ status: 500 });
	});

	it('stores what came back: the next plain read answers the new value', async () => {
		const { wikidata, requests, state } = world();
		expect(await wikidata.getClaims(QID, 'P434')).toHaveLength(1);
		state.empty = true;
		expect(await wikidata.getClaims(QID, 'P434')).toHaveLength(1);
		expect(await wikidata.getClaims(QID, 'P434', { refresh: true })).toEqual([]);
		expect(await wikidata.getClaims(QID, 'P434')).toEqual([]);
		expect(requests).toHaveLength(2);
	});

	it('asks again for every id of a batch, the stored ones included', async () => {
		const { wikidata, requests } = world();
		await wikidata.getSitelinks([QID], { languages: ['en'] });
		await wikidata.getSitelinks([QID, 'Q9000002'], { languages: ['en'], refresh: true });
		expect(requests[1]?.get('ids')).toBe(`${QID}|Q9000002`);
	});

	it('reaches the claims a genre list is built from', async () => {
		const { wikidata, requests } = world();
		await wikidata.getGenres(QID, { languages: ['en'] });
		const before = requests.filter((params) => params.get('action') === 'wbgetclaims').length;
		await wikidata.getGenres(QID, { languages: ['en'], refresh: true });
		expect(requests.filter((params) => params.get('action') === 'wbgetclaims')).toHaveLength(before + 1);
	});
});

describe('the lifetime of an entry', () => {
	it('is 7 days by default, for every cached read', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const { wikidata, requests } = world();
		for (const [, read] of CACHED_READS) await read(wikidata);
		const sent = requests.length;

		vi.setSystemTime(Date.now() + 7 * DAY_MS - 1);
		for (const [, read] of CACHED_READS) await read(wikidata);
		expect(requests).toHaveLength(sent);

		vi.setSystemTime(Date.now() + 1);
		for (const [, read] of CACHED_READS) await read(wikidata);
		// Every read asks again; the genre list re-reads the claims and the label it shares.
		expect(requests.length).toBeGreaterThanOrEqual(sent + CACHED_READS.length);
	});
});

describe('the request priority', () => {
	function recordingWikimedia() {
		const seen: { action: string; options: WikimediaReadOptions | undefined }[] = [];
		const wikimedia: WikimediaClient = {
			getJson: async () => null,
			action: async <T>(
				_host: string,
				params: Record<string, string>,
				options?: WikimediaReadOptions,
			): Promise<T> => {
				seen.push({ action: `${params.action}:${params.props ?? params.property ?? ''}`, options });
				if (params.action === 'query') return searchHit(QID, 1).body as T;
				if (params.action === 'wbsearchentities') return { search: [] } as T;
				if (params.action === 'wbgetclaims') {
					return claims('P136', rankedClaim({ id: GENRE })).body as T;
				}
				const ids = (params.ids ?? '').split('|');
				return entities(
					Object.fromEntries(
						ids.map((id) => [
							id,
							{ ...labelsOf({ en: 'Label' }), ...sitelinksOf({ enwiki: 'Title' }) },
						]),
					),
				).body as T;
			},
		};
		return { wikimedia, seen };
	}

	it.each(['high', 'low'] as const)('reaches the gate from every read (%s)', async (priority) => {
		const { wikimedia, seen } = recordingWikimedia();
		const wikidata = createWikidataClient({ wikimedia });

		await wikidata.findEntityByExternalId('P2850', APPLE_ID, { priority });
		await wikidata.getClaims(QID, 'P434', { priority });
		await wikidata.getSitelinks([QID], { languages: ['en'], priority });
		await wikidata.getLabels([QID], { languages: ['en'], priority });
		await wikidata.getGenres(QID, { languages: ['en'], priority });
		await wikidata.searchEntities('Example', { language: 'en', priority });

		expect(seen.map((entry) => entry.action)).toEqual([
			'query:',
			'wbgetclaims:',
			'wbgetentities:sitelinks',
			'wbgetentities:labels',
			'wbgetclaims:',
			'wbgetentities:labels',
			'wbsearchentities:',
		]);
		for (const entry of seen) expect(entry.options?.priority).toBe(priority);
	});

	it('passes the call ticket and the queue bound to every request of every read', async () => {
		const { wikimedia, seen } = recordingWikimedia();
		const wikidata = createWikidataClient({ wikimedia });
		const ticket = createQueueTicket();
		const options = { ticket, maxQueueMs: 4_000 } as const;

		await wikidata.findEntityByExternalId('P2850', APPLE_ID, options);
		await wikidata.getClaims(QID, 'P434', options);
		await wikidata.getSitelinks([QID], { languages: ['en'], ...options });
		await wikidata.getLabels([QID], { languages: ['en'], ...options });
		await wikidata.getGenres(QID, { languages: ['en'], ...options });
		await wikidata.searchEntities('Example', { language: 'en', ...options });

		expect(seen).toHaveLength(7);
		for (const entry of seen) {
			expect(entry.options?.ticket).toBe(ticket);
			expect(entry.options?.maxQueueMs).toBe(4_000);
		}
	});

	it('is left to the gate when a read names none', async () => {
		const { wikimedia, seen } = recordingWikimedia();
		const wikidata = createWikidataClient({ wikimedia });
		await wikidata.getClaims(QID, 'P434');
		await wikidata.getSitelinks([QID], { languages: ['en'] });
		for (const entry of seen) expect(entry.options?.priority).toBeUndefined();
	});
});
