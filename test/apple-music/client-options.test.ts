import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppleMusicError } from '../../src/apple-music/index';
import type { AppleMusicClient, AppleMusicTokenRequest } from '../../src/apple-music/index';
import { ConfigError, RateLimitError, type StaleAnswerEvent } from '../../src/core/index';
import { unhandledRejectionsOf } from '../core/helpers';
import {
	NO_RELATED,
	album,
	artist,
	bearer,
	errorBody,
	fakeFetch,
	page,
	testClient,
	unsignedToken,
} from './fixtures';

const HOUR = 60 * 60_000;
const OK = { body: page([album()]) };
const DOWN = { status: 500, repeat: true };
/** One send per request: a failure surfaces without a timer. */
const once = { attempts: 1 };

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
});

afterEach(() => {
	vi.useRealTimers();
});

describe('apple-music staleOnError', () => {
	it("defaults to 'never': a failed read rejects although an older copy is stored", async () => {
		const onStale = vi.fn();
		const client = testClient(fakeFetch([OK, DOWN]).fetch, { retry: once, onStale });
		await client.getAlbum('5001');
		vi.setSystemTime(Date.now() + 6 * HOUR + 1);
		await expect(client.getAlbum('5001')).rejects.toBeInstanceOf(AppleMusicError);
		await expect(client.getAlbum('5001', { refresh: true })).rejects.toBeInstanceOf(AppleMusicError);
		expect(onStale).not.toHaveBeenCalled();
	});

	it("'reads': a failed read is answered from the older copy and reported; a failed refresh surfaces", async () => {
		const events: StaleAnswerEvent[] = [];
		const client = testClient(fakeFetch([OK, DOWN]).fetch, {
			retry: once,
			staleOnError: 'reads',
			onStale: (event) => events.push(event),
		});
		await client.getAlbum('5001');
		vi.setSystemTime(Date.now() + 6 * HOUR + 1);
		await expect(client.getAlbum('5001')).resolves.toMatchObject({ id: '5001' });
		expect(events).toHaveLength(1);
		expect(events[0]?.ageMs).toBe(6 * HOUR + 1);
		expect(events[0]?.error).toBeInstanceOf(AppleMusicError);
		expect(events[0]?.key).toContain('/albums/5001');
		await expect(client.getAlbum('5001', { refresh: true })).rejects.toBeInstanceOf(AppleMusicError);
		expect(events).toHaveLength(1);
	});

	it("'reads-and-refresh': a failed refresh keeps the stored answer, inside its lifetime too", async () => {
		const onStale = vi.fn();
		const client = testClient(fakeFetch([OK, DOWN]).fetch, {
			retry: once,
			staleOnError: 'reads-and-refresh',
			onStale,
		});
		await client.getAlbum('5001');
		await expect(client.getAlbum('5001', { refresh: true })).resolves.toMatchObject({ id: '5001' });
		expect(onStale).toHaveBeenCalledTimes(1);
	});

	it.each([
		[
			'search',
			'search',
			(client: AppleMusicClient, refresh: boolean) => client.search('nova', { refresh }),
		],
		[
			'search',
			'searchSuggestions',
			(client: AppleMusicClient, refresh: boolean) => client.searchSuggestions('nova', { refresh }),
		],
		[
			'request',
			'request',
			(client: AppleMusicClient, refresh: boolean) =>
				client.request('/albums/5001', { refresh, cache: { ttlMs: HOUR } }),
		],
	] as const)('onStale names the kind %s for %s', async (kind, _method, read) => {
		const events: StaleAnswerEvent[] = [];
		const results = {
			artists: { data: [artist()] },
			suggestions: [{ kind: 'terms', searchTerm: 'nova', displayTerm: 'nova' }],
		};
		const client = testClient(fakeFetch([{ body: { ...OK.body, results } }, DOWN]).fetch, {
			retry: once,
			staleOnError: 'reads-and-refresh',
			onStale: (event) => events.push(event),
		});
		const first = await read(client, false);
		await expect(read(client, true)).resolves.toEqual(first);
		expect(events.map((event) => event.kind)).toEqual([kind]);
	});

	it.each([401, 403])('never answers a %i from a copy', async (status) => {
		const onStale = vi.fn();
		const client = testClient(fakeFetch([OK, { status, repeat: true }]).fetch, {
			retry: once,
			staleOnError: 'reads-and-refresh',
			onStale,
		});
		await client.getAlbum('5001');
		vi.setSystemTime(Date.now() + 6 * HOUR + 1);
		await expect(client.getAlbum('5001')).rejects.toMatchObject({ status });
		await expect(client.getAlbum('5001', { refresh: true })).rejects.toMatchObject({ status });
		expect(onStale).not.toHaveBeenCalled();
	});

	it('never answers from a copy older than ttl.maxStaleMs', async () => {
		const client = testClient(fakeFetch([OK, DOWN]).fetch, {
			retry: once,
			staleOnError: 'reads',
			ttl: { maxStaleMs: 8 * HOUR },
		});
		await client.getAlbum('5001');
		vi.setSystemTime(Date.now() + 8 * HOUR + 1);
		await expect(client.getAlbum('5001')).rejects.toBeInstanceOf(AppleMusicError);
	});

	it('never answers a failure from a remembered miss: a null resource, an empty relationship page', async () => {
		const fake = fakeFetch([{ status: 404 }, { status: 404, body: NO_RELATED }, DOWN]);
		const client = testClient(fake.fetch, { retry: once, staleOnError: 'reads-and-refresh' });
		await expect(client.getAlbum('404404')).resolves.toBeNull();
		await expect(client.getArtistAlbums('9001')).resolves.toEqual({ data: [] });
		vi.setSystemTime(Date.now() + 4 * HOUR);
		await expect(client.getAlbum('404404')).rejects.toBeInstanceOf(AppleMusicError);
		await expect(client.getArtistAlbums('9001')).rejects.toBeInstanceOf(AppleMusicError);
	});

	it('an onStale that throws or rejects does not fail the read, nor leaves a rejection unhandled', async () => {
		// Plain functions, not `vi.fn`: a mock attaches its own handlers to a returned promise.
		let calls = 0;
		for (const onStale of [
			(): never => {
				calls++;
				throw new Error('observer threw');
			},
			async (): Promise<never> => {
				calls++;
				throw new Error('observer rejected');
			},
		]) {
			const client = testClient(fakeFetch([OK, DOWN]).fetch, {
				retry: once,
				staleOnError: 'reads',
				onStale,
			});
			await client.getAlbum('5001');
			vi.setSystemTime(Date.now() + 6 * HOUR + 1);
			const unhandled = await unhandledRejectionsOf(async () => {
				await expect(client.getAlbum('5001')).resolves.toMatchObject({ id: '5001' });
			});
			expect(unhandled).toEqual([]);
		}
		expect(calls).toBe(2);
	});

	it('refuses an unknown mode and an onStale that is no function', () => {
		const { fetch } = fakeFetch([]);
		expect(() => testClient(fetch, { staleOnError: 'always' as never })).toThrow(ConfigError);
		expect(() => testClient(fetch, { staleOnError: true as never })).toThrow(
			"apple-music: `staleOnError` must be 'never', 'reads' or 'reads-and-refresh', got true.",
		);
		expect(() => testClient(fetch, { onStale: 'log' as never })).toThrow(ConfigError);
		expect(() => testClient(fetch, { ttl: { maxStaleMs: -1 } })).toThrow(ConfigError);
	});
});

describe('apple-music: a missing parent is told from an empty list', () => {
	it('marks the page of a relationship or view whose route answered another 404', async () => {
		const fake = fakeFetch([
			{ match: '/artists/1/albums', status: 404, body: errorBody('40400', 'Resource Not Found') },
			{ match: '/artists/1/view/', status: 404, text: 'Not Found' },
			{ match: '/artists/2/albums', status: 404, body: NO_RELATED },
			{ match: '/artists/3/albums', body: page([]) },
		]);
		const client = testClient(fake.fetch);
		await expect(client.getArtistAlbums('1')).resolves.toEqual({ data: [], missing: true });
		// The remembered miss says so as well.
		await expect(client.getArtistAlbums('1')).resolves.toEqual({ data: [], missing: true });
		await expect(client.getArtistView('1', 'singles')).resolves.toEqual({ data: [], missing: true });
		await expect(client.getArtistAlbums('2')).resolves.toEqual({ data: [] });
		await expect(client.getArtistAlbums('3')).resolves.toEqual({ data: [] });
		expect(fake.calls).toHaveLength(4);
	});

	it('marks the track list of an unknown album, not the one of an album without tracks', async () => {
		const fake = fakeFetch([{ match: '/albums/404404', status: 404 }, { body: page([album()]) }]);
		const client = testClient(fake.fetch);
		await expect(client.getAlbumTracks('404404')).resolves.toEqual({
			data: [],
			truncated: false,
			missing: true,
		});
		await expect(client.getAlbumTracks('5001')).resolves.toEqual({ data: [], truncated: false });
	});
});

describe('apple-music retry.onLongRetryAfter', () => {
	const LONG = { status: 429, headers: { 'Retry-After': '120' } };

	it("'fail' (the default) surfaces the 429 at once", async () => {
		const fake = fakeFetch([LONG, OK]);
		const failure = testClient(fake.fetch, { retry: { onLongRetryAfter: 'fail' } })
			.getAlbum('5001')
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(0);
		expect(await failure).toBeInstanceOf(RateLimitError);
		expect(fake.calls).toHaveLength(1);
	});

	it("'clamp' waits maxDelayMs and repeats while attempts are left", async () => {
		const fake = fakeFetch([LONG, LONG, LONG, OK]);
		const client = testClient(fake.fetch, { retry: { onLongRetryAfter: 'clamp', maxDelayMs: 4000 } });
		const result = client.getAlbum('5001').catch((caught: unknown) => caught);
		await vi.advanceTimersByTimeAsync(3999);
		expect(fake.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(fake.calls).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(4000);
		expect(fake.calls).toHaveLength(3);
		// Three attempts by default: the third 429 surfaces with the server's own figure.
		const error = (await result) as RateLimitError;
		expect(error).toBeInstanceOf(RateLimitError);
		expect(error.retryAfterMs).toBe(120_000);
	});

	it('refuses any other value', () => {
		expect(() =>
			testClient(fakeFetch([]).fetch, { retry: { onLongRetryAfter: 'wait' as never } }),
		).toThrow("apple-music: `retry.onLongRetryAfter` must be 'fail' or 'clamp', got wait.");
	});
});

describe('apple-music tokenFreshness', () => {
	const farExp = Math.floor(Date.UTC(2026, 8, 1) / 1000);
	const first = unsignedToken({ exp: farExp }, 'first');
	const second = unsignedToken({ exp: farExp }, 'second');

	function supplier(tokens: string[]) {
		const requests: AppleMusicTokenRequest[] = [];
		let index = 0;
		const getToken = vi.fn(async (request: AppleMusicTokenRequest) => {
			requests.push(request);
			const token = tokens[Math.min(index, tokens.length - 1)] as string;
			index++;
			return token;
		});
		return { getToken, requests };
	}

	it("'expiry' (the default) never asks again for a token far from its exp", async () => {
		const { getToken } = supplier([first, second]);
		const fake = fakeFetch([{ ...OK, repeat: true }]);
		const client = testClient(fake.fetch, { getToken });
		await client.getAlbum('1');
		vi.setSystemTime(Date.now() + 10 * 60_000);
		await client.getAlbum('2');
		expect(getToken).toHaveBeenCalledTimes(1);
		expect(bearer(fake.calls[1])).toBe(`Bearer ${first}`);
	});

	it("'supplier' asks again whatever exp says, at most once a minute, and uses the answer", async () => {
		const { getToken, requests } = supplier([first, second]);
		const fake = fakeFetch([{ ...OK, repeat: true }]);
		const client = testClient(fake.fetch, { getToken, tokenFreshness: 'supplier' });
		await client.getAlbum('1');
		// The first request with a held token asks; the ones inside the minute after it do not.
		// The asking request goes out with the held token; the answer serves the next one.
		await client.getAlbum('2');
		expect(requests.map((request) => request.reason)).toEqual(['initial', 'recheck']);
		expect(bearer(fake.calls[1])).toBe(`Bearer ${first}`);
		await client.getAlbum('2b');
		expect(bearer(fake.calls[2])).toBe(`Bearer ${second}`);
		expect(getToken).toHaveBeenCalledTimes(2);
		vi.setSystemTime(Date.now() + 59_999);
		await client.getAlbum('3');
		expect(getToken).toHaveBeenCalledTimes(2);
		vi.setSystemTime(Date.now() + 1);
		await client.getAlbum('4');
		expect(getToken).toHaveBeenCalledTimes(3);
		expect(requests[2]?.reason).toBe('recheck');
	});

	it("'supplier': requests that start together share one ask", async () => {
		const { getToken } = supplier([first, second]);
		const fake = fakeFetch([{ ...OK, repeat: true }]);
		const client = testClient(fake.fetch, { getToken, tokenFreshness: 'supplier' });
		await client.getAlbum('1');
		await Promise.all([client.getAlbum('2'), client.getAlbum('3'), client.getAlbum('4')]);
		expect(getToken).toHaveBeenCalledTimes(2);
		// None of them waited for the ask; every request after it sends its answer.
		expect(fake.calls.slice(1).map(bearer)).toEqual(Array(3).fill(`Bearer ${first}`));
		await client.getAlbum('5');
		expect(bearer(fake.calls[4])).toBe(`Bearer ${second}`);
	});

	it("'supplier': a recheck that never settles holds up no request with a valid token", async () => {
		let calls = 0;
		const getToken = vi.fn(() => {
			calls++;
			return calls === 1 ? first : new Promise<string>(() => {});
		});
		const fake = fakeFetch([{ ...OK, repeat: true }]);
		const client = testClient(fake.fetch, { getToken, tokenFreshness: 'supplier' });
		await client.getAlbum('1');
		let settled = false;
		const pending = client.getAlbum('2').then(() => {
			settled = true;
		});
		// No time passes: the request does not wait for the supplier's deadline (15 s).
		await vi.advanceTimersByTimeAsync(0);
		expect(settled).toBe(true);
		await pending;
		expect(getToken).toHaveBeenCalledTimes(2);
		expect(bearer(fake.calls[1])).toBe(`Bearer ${first}`);
	});

	it("'supplier': a 401 still starts a renewal at once", async () => {
		const { getToken, requests } = supplier([first, second]);
		const fake = fakeFetch([{ status: 401 }, { ...OK, repeat: true }]);
		const client = testClient(fake.fetch, { getToken, tokenFreshness: 'supplier' });
		await expect(client.getAlbum('1')).resolves.toMatchObject({ id: '5001' });
		expect(requests).toEqual([{ reason: 'initial' }, { reason: 'unauthorized', rejectedToken: first }]);
		expect(fake.calls.map(bearer)).toEqual([`Bearer ${first}`, `Bearer ${second}`]);
	});

	it("'supplier': an expiring ask is waited for", async () => {
		// Inside the default refresh margin.
		const expiring = unsignedToken({ exp: Math.floor(Date.now() / 1000) + 60 }, 'expiring');
		const { getToken, requests } = supplier([expiring, second]);
		const fake = fakeFetch([{ ...OK, repeat: true }]);
		const client = testClient(fake.fetch, { getToken, tokenFreshness: 'supplier' });
		await client.getAlbum('1');
		await client.getAlbum('2');
		expect(requests.map((request) => request.reason)).toEqual(['initial', 'expiring']);
		expect(fake.calls.map(bearer)).toEqual([`Bearer ${expiring}`, `Bearer ${second}`]);
	});

	it("'supplier': a failed ask keeps the held token", async () => {
		let calls = 0;
		const getToken = vi.fn(async () => {
			calls++;
			if (calls > 1) throw new Error('token endpoint down');
			return first;
		});
		const fake = fakeFetch([{ ...OK, repeat: true }]);
		const client = testClient(fake.fetch, { getToken, tokenFreshness: 'supplier' });
		await client.getAlbum('1');
		await expect(client.getAlbum('2')).resolves.toMatchObject({ id: '5001' });
		expect(bearer(fake.calls[1])).toBe(`Bearer ${first}`);
	});

	it('refuses the mode with a static token, and any other value', () => {
		const { fetch } = fakeFetch([]);
		expect(() => testClient(fetch, { tokenFreshness: 'supplier' })).toThrow(ConfigError);
		expect(() => testClient(fetch, { tokenFreshness: 'expiry' })).not.toThrow();
		expect(() =>
			testClient(fetch, { getToken: async () => first, tokenFreshness: 'always' as never }),
		).toThrow("apple-music: `tokenFreshness` must be 'expiry' or 'supplier', got always.");
	});
});
