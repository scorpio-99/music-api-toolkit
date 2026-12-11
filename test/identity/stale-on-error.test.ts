import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, HttpError } from '../../src/core/index';
import {
	APPLE_ID,
	DAY_MS,
	MBID_A,
	Q1,
	SEARCH,
	bridgedRoutes,
	createWorld,
	driven,
	searchNone,
	shortLivedWorld,
	takeDown,
	type Routes,
	type World,
} from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

function world(routes: Routes, staleOnError?: 'never' | 'reads' | 'reads-and-refresh'): World {
	return shortLivedWorld(routes, { staleOnError });
}

describe('identity staleOnError', () => {
	it("defaults to 'reads': a failed lookup is stale, a failed refresh is failed", async () => {
		const routes = bridgedRoutes();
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
		const routes = bridgedRoutes();
		const { bridge } = world(routes, 'never');
		await bridge.resolveArtistLinks(APPLE_ID);
		await bridge.resolveEntityLinks(Q1);
		vi.setSystemTime(Date.now() + DAY_MS);
		takeDown(routes);
		const failed = await bridge.resolveArtistLinks(APPLE_ID);
		expect(failed).toMatchObject({ status: 'failed', links: { qid: null } });
		expect(failed.stale).toBeUndefined();
		expect(failed.error).toBeInstanceOf(HttpError);
		expect((await driven(() => bridge.resolveEntityLinks(Q1))).status).toBe('failed');
	});

	it("'reads-and-refresh': a failed refresh is answered from the stored result, flagged stale", async () => {
		const routes = bridgedRoutes();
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
		expect(await driven(() => bridge.resolveEntityLinks(Q1, { refresh: true }))).toMatchObject({
			status: 'found',
			stale: true,
		});
	});

	it('\'reads-and-refresh\' still never answers from a stored "none" or past ttl.maxStaleMs', async () => {
		const routes: Routes = { [SEARCH]: searchNone() };
		const none = world(routes, 'reads-and-refresh');
		expect((await none.bridge.resolveArtistLinks(APPLE_ID)).status).toBe('none');
		vi.setSystemTime(Date.now() + DAY_MS);
		takeDown(routes);
		expect((await none.bridge.resolveArtistLinks(APPLE_ID, { refresh: true })).status).toBe('failed');

		const found = bridgedRoutes();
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
