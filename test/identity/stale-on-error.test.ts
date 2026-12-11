import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, HttpError } from '../../src/core/index';
import type { FakeResponseInit } from '../core/helpers';
import {
	APPLE_ID,
	DAY_MS,
	HOUR_MS,
	MBID_A,
	Q1,
	claimValues,
	createWorld,
	recordingCache,
	rejectionOf,
	searchHit,
	sitelinks,
	type Routes,
	type World,
} from './fixtures';

const SEARCH = `search:P2850=${APPLE_ID}`;
const DOWN: FakeResponseInit = { status: 500, body: {} };

afterEach(() => {
	vi.useRealTimers();
});

function bridged(): Routes {
	return {
		[SEARCH]: searchHit(Q1, 3),
		[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		[`claims:${Q1}:P434`]: claimValues('P434', MBID_A),
	};
}

function takeDown(routes: Routes): void {
	for (const kind of Object.keys(routes)) routes[kind] = DOWN;
}

function world(routes: Routes, staleOnError?: 'never' | 'reads' | 'reads-and-refresh'): World {
	vi.useFakeTimers({ toFake: ['Date'] });
	return createWorld(routes, {
		cache: recordingCache({ maxStaleMs: 365 * DAY_MS }),
		wikidataTtl: { readsMs: HOUR_MS },
		bridge: { ttl: { linksMs: HOUR_MS }, staleOnError },
	});
}

describe('identity staleOnError', () => {
	it("defaults to 'reads': a failed lookup is stale, a failed refresh is failed", async () => {
		const routes = bridged();
		const { bridge } = world(routes);
		await bridge.resolveArtistLinks(APPLE_ID);
		vi.setSystemTime(Date.now() + DAY_MS);
		takeDown(routes);
		expect(await bridge.resolveArtistLinks(APPLE_ID)).toMatchObject({ status: 'found', stale: true });
		const refreshed = await bridge.resolveArtistLinks(APPLE_ID, { refresh: true });
		expect(refreshed).toMatchObject({ status: 'failed' });
		expect(refreshed.stale).toBeUndefined();
	});

	it("'never': no failed lookup is answered from the stored result", async () => {
		const routes = bridged();
		const { bridge } = world(routes, 'never');
		await bridge.resolveArtistLinks(APPLE_ID);
		await bridge.resolveEntityLinks(Q1);
		vi.setSystemTime(Date.now() + DAY_MS);
		takeDown(routes);
		const failed = await bridge.resolveArtistLinks(APPLE_ID);
		expect(failed).toMatchObject({ status: 'failed', links: { qid: null } });
		expect(failed.stale).toBeUndefined();
		expect(failed.error).toBeInstanceOf(HttpError);
		expect((await bridge.resolveEntityLinks(Q1)).status).toBe('failed');
	});

	it("'reads-and-refresh': a failed refresh is answered from the stored result, flagged stale", async () => {
		const routes = bridged();
		const { bridge } = world(routes, 'reads-and-refresh');
		await bridge.resolveArtistLinks(APPLE_ID);
		await bridge.resolveEntityLinks(Q1);
		vi.setSystemTime(Date.now() + DAY_MS);
		takeDown(routes);
		expect(await bridge.resolveArtistLinks(APPLE_ID, { refresh: true })).toMatchObject({
			status: 'found',
			stale: true,
			staleAgeMs: DAY_MS,
			links: { qid: Q1, mbid: MBID_A },
		});
		expect(await bridge.resolveEntityLinks(Q1, { refresh: true })).toMatchObject({
			status: 'found',
			stale: true,
		});
	});

	it('\'reads-and-refresh\' still never answers from a stored "none" or past ttl.maxStaleMs', async () => {
		const routes: Routes = { [SEARCH]: { body: { batchcomplete: '' } } };
		const none = world(routes, 'reads-and-refresh');
		expect((await none.bridge.resolveArtistLinks(APPLE_ID)).status).toBe('none');
		vi.setSystemTime(Date.now() + DAY_MS);
		takeDown(routes);
		expect((await none.bridge.resolveArtistLinks(APPLE_ID, { refresh: true })).status).toBe('failed');

		const found = bridged();
		const aged = world(found, 'reads-and-refresh');
		await aged.bridge.resolveArtistLinks(APPLE_ID);
		vi.setSystemTime(Date.now() + 30 * DAY_MS + 1);
		takeDown(found);
		expect((await aged.bridge.resolveArtistLinks(APPLE_ID, { refresh: true })).status).toBe('failed');
	});

	it('refuses an unknown mode', () => {
		expect(() => createWorld({}, { bridge: { staleOnError: 'always' as never } })).toThrow(ConfigError);
		expect(() => createWorld({}, { bridge: { staleOnError: 'always' as never } })).toThrow(
			"identity: `staleOnError` must be 'never', 'reads' or 'reads-and-refresh', got \"always\".",
		);
	});
});

describe('the article titles of an item already held', () => {
	const routes = (): Routes => ({ [`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }) });

	it('getEntityArticleTitles needs no Apple id: one sitelinks read, no search', async () => {
		const { bridge, sent } = createWorld(routes());
		expect(await bridge.getEntityArticleTitles(Q1)).toEqual({
			qid: Q1,
			titles: { en: 'Example Artist' },
			homeLanguage: null,
		});
		expect(sent).toEqual([`sitelinks:${Q1}`]);
	});

	it('getArticleTitles answers the same with an Apple id next to the item', async () => {
		const { bridge, sent } = createWorld(routes());
		const withId = await bridge.getArticleTitles(APPLE_ID, { knownQid: Q1 });
		expect(withId).toEqual(await bridge.getEntityArticleTitles(Q1));
		expect(sent).toEqual([`sitelinks:${Q1}`]);
	});

	it('rejects with TypeError, before any request, without an Apple id or an item id', async () => {
		const { bridge, sent } = createWorld(routes());
		for (const options of [undefined, {}, { knownQid: null }, { knownQid: Q1 }]) {
			expect(
				await rejectionOf(bridge.getArticleTitles(null as never, options as never)),
			).toBeInstanceOf(TypeError);
		}
		for (const qid of [null, '', 'not-an-item', 'Q', 42]) {
			expect(await rejectionOf(bridge.getEntityArticleTitles(qid as never))).toBeInstanceOf(TypeError);
		}
		// An id that is given is still checked, item or not.
		expect(await rejectionOf(bridge.getArticleTitles('abc', { knownQid: Q1 }))).toBeInstanceOf(TypeError);
		expect(sent).toEqual([]);
	});
});
