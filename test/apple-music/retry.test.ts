import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppleMusicError, AppleMusicRateLimitError } from '../../src/apple-music/index';
import { RateLimitError } from '../../src/core/index';
import { album, errorBody, fakeFetch, page, testClient } from './fixtures';

const OK = { body: page([album()]) };

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
});

afterEach(() => {
	vi.useRealTimers();
});

describe('apple-music retry lane: 401', () => {
	it('never retries a 401, even when retryStatuses names it', async () => {
		const fake = fakeFetch([{ status: 401, repeat: true }]);
		const client = testClient(fake.fetch, { retry: { retryStatuses: [401, 503], baseDelayMs: 0 } });
		await expect(client.getAlbum('5001')).rejects.toMatchObject({ status: 401 });
		expect(fake.calls).toHaveLength(1);
		// With a supplier: one renewal, and the 401 of the renewed token ends the request.
		const supplied = fakeFetch([{ status: 401, repeat: true }]);
		let issued = 0;
		const renewing = testClient(supplied.fetch, {
			getToken: () => `token-number-${String(++issued)}`,
			retry: { retryStatuses: [401, 503], baseDelayMs: 0 },
		});
		const result = renewing.getAlbum('5001').catch((error: unknown) => error);
		// Time for any back-off a retry would take: none is taken.
		await vi.advanceTimersByTimeAsync(1000);
		await expect(result).resolves.toMatchObject({ status: 401 });
		expect(supplied.calls).toHaveLength(2);
	});
});

describe('apple-music retry lane', () => {
	it('repeats after a 429 and waits exactly the Retry-After seconds', async () => {
		const fake = fakeFetch([{ status: 429, headers: { 'Retry-After': '2' } }, OK]);
		const result = testClient(fake.fetch).getAlbum('5001');
		await vi.advanceTimersByTimeAsync(1999);
		expect(fake.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		await expect(result).resolves.toMatchObject({ id: '5001' });
		expect(fake.calls).toHaveLength(2);
	});

	it('honours a Retry-After given as an HTTP date', async () => {
		const at = new Date(Date.now() + 3000).toUTCString();
		const fake = fakeFetch([{ status: 503, headers: { 'retry-after': at } }, OK]);
		const result = testClient(fake.fetch).getAlbum('5001');
		await vi.advanceTimersByTimeAsync(2999);
		expect(fake.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		await result;
		expect(fake.calls).toHaveLength(2);
	});

	it('falls back to 500 ms, then 1000 ms, for an unusable Retry-After', async () => {
		const fake = fakeFetch([{ status: 503, headers: { 'Retry-After': 'soon' } }, { status: 503 }, OK]);
		const result = testClient(fake.fetch).getAlbum('5001');
		await vi.advanceTimersByTimeAsync(499);
		expect(fake.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(fake.calls).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(999);
		expect(fake.calls).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		await result;
		expect(fake.calls).toHaveLength(3);
	});

	it('does not retry a 429 whose Retry-After exceeds maxDelayMs: RateLimitError with retryAfterMs at once', async () => {
		const fake = fakeFetch([{ status: 429, headers: { 'Retry-After': '120' }, repeat: true }]);
		const failure = testClient(fake.fetch)
			.getAlbum('5001')
			.catch((error: unknown) => error);
		// No timer has to run: nothing is waited out.
		await vi.advanceTimersByTimeAsync(0);
		const error = (await failure) as RateLimitError;
		expect(error).toBeInstanceOf(RateLimitError);
		expect(error).toMatchObject({ status: 429, retryAfterMs: 120_000, provider: 'apple-music' });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fake.calls).toHaveLength(1);
	});

	it('does not retry a 503 whose Retry-After exceeds maxDelayMs either', async () => {
		const fake = fakeFetch([{ status: 503, headers: { 'Retry-After': '11' }, repeat: true }]);
		const failure = testClient(fake.fetch)
			.getAlbum('5001')
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(0);
		expect(await failure).toMatchObject({ name: 'AppleMusicError', status: 503, retryAfterMs: 11_000 });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fake.calls).toHaveLength(1);
	});

	it('waits out a Retry-After of exactly maxDelayMs', async () => {
		const fake = fakeFetch([{ status: 429, headers: { 'Retry-After': '10' } }, OK]);
		const result = testClient(fake.fetch).getAlbum('5001');
		await vi.advanceTimersByTimeAsync(9999);
		expect(fake.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		await result;
		expect(fake.calls).toHaveLength(2);
	});

	it.each([500, 502, 504])('waits out the Retry-After of a %i', async (status) => {
		const fake = fakeFetch([{ status, headers: { 'Retry-After': '4' } }, OK]);
		const result = testClient(fake.fetch).getAlbum('5001');
		await vi.advanceTimersByTimeAsync(3999);
		expect(fake.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		await result;
		expect(fake.calls).toHaveLength(2);
	});

	it("a Retry-After above maxDelayMs on a 500 fails the request under 'fail', is cut under 'clamp'", async () => {
		const LONG = { status: 500, headers: { 'Retry-After': '60' } };
		const failing = fakeFetch([LONG, OK]);
		const failure = testClient(failing.fetch)
			.getAlbum('5001')
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await failure).toMatchObject({ status: 500, retryAfterMs: 60_000 });
		expect(failing.calls).toHaveLength(1);

		const clamped = fakeFetch([LONG, OK]);
		const result = testClient(clamped.fetch, { retry: { onLongRetryAfter: 'clamp' } }).getAlbum('5001');
		await vi.advanceTimersByTimeAsync(9999);
		expect(clamped.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		await expect(result).resolves.toMatchObject({ id: '5001' });
		expect(clamped.calls).toHaveLength(2);
	});

	it('adds jitter within jitterMs on top of the back-off of a status that is no throttle answer', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
		const fake = fakeFetch([{ status: 500 }, OK]);
		const result = testClient(fake.fetch, { retry: { jitterMs: 400 } }).getAlbum('5001');
		await vi.advanceTimersByTimeAsync(699);
		expect(fake.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		await result;
		expect(fake.calls).toHaveLength(2);
	});

	it('gives up after exactly three attempts on 503', async () => {
		const fake = fakeFetch([{ status: 503, repeat: true }]);
		const result = expect(testClient(fake.fetch).getAlbum('5001')).rejects.toMatchObject({
			name: 'AppleMusicError',
			status: 503,
		});
		await vi.advanceTimersByTimeAsync(60_000);
		await result;
		expect(fake.calls).toHaveLength(3);
	});

	it('throws RateLimitError with retryAfterMs after the last 429', async () => {
		const fake = fakeFetch([
			{
				status: 429,
				headers: { 'Retry-After': '4' },
				body: errorBody('42900', 'Too Many Requests', 'slow down', '429'),
				repeat: true,
			},
		]);
		const failure = testClient(fake.fetch)
			.getAlbum('5001')
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(60_000);
		const error = (await failure) as RateLimitError;
		expect(error).toBeInstanceOf(RateLimitError);
		// The module's own class, with the fields its other HTTP errors carry.
		expect(error).toBeInstanceOf(AppleMusicRateLimitError);
		expect(error).toMatchObject({
			name: 'AppleMusicRateLimitError',
			path: '/albums/5001',
			storefront: 'us',
			title: 'Too Many Requests',
			detail: 'slow down',
			status: 429,
			retryAfterMs: 4000,
			code: '42900',
			provider: 'apple-music',
		});
		expect(fake.calls).toHaveLength(3);
	});

	it.each([400, 403, 404])('does not retry a %i', async (status) => {
		const fake = fakeFetch([{ status, repeat: true }]);
		await expect(testClient(fake.fetch).getArtists(['1'])).rejects.toBeInstanceOf(AppleMusicError);
		expect(fake.calls).toHaveLength(1);
	});

	it('gives its slot back during the back-off', async () => {
		const fake = fakeFetch([
			{ match: '/albums/1', status: 500 },
			{ match: '/albums/2', body: page([album({ id: '2' })]) },
			OK,
		]);
		const client = testClient(fake.fetch, { concurrency: 1 });
		const first = client.getAlbum('1');
		const second = client.getAlbum('2');
		await vi.advanceTimersByTimeAsync(0);
		// The second request has finished while the first is still asleep.
		await expect(second).resolves.toMatchObject({ id: '2' });
		expect(fake.calls).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(500);
		await expect(first).resolves.not.toBeNull();
		expect(fake.calls).toHaveLength(3);
	});

	it('lets a request that arrives during the back-off of a 500 through at once', async () => {
		const fake = fakeFetch([
			{ match: '/albums/1', status: 500 },
			{ match: '/albums/2', body: page([album({ id: '2' })]) },
			OK,
		]);
		const client = testClient(fake.fetch, { concurrency: 1 });
		const first = client.getAlbum('1');
		await vi.advanceTimersByTimeAsync(100);
		expect(fake.calls).toHaveLength(1);
		// The first request sleeps for 500 ms and holds no slot while it does: neither the
		// one of its failed attempt nor a new one taken for the sleep.
		const second = client.getAlbum('2');
		await vi.advanceTimersByTimeAsync(0);
		await expect(second).resolves.toMatchObject({ id: '2' });
		expect(fake.calls).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(400);
		await expect(first).resolves.not.toBeNull();
		expect(fake.calls).toHaveLength(3);
	});

	it('respects a custom policy: attempts, statuses and delays', async () => {
		const fake = fakeFetch([{ status: 418, repeat: true }]);
		const client = testClient(fake.fetch, {
			retry: { attempts: 5, retryStatuses: [418], baseDelayMs: 10, maxDelayMs: 25 },
		});
		const result = expect(client.getArtists(['1'])).rejects.toMatchObject({ status: 418 });
		// 10 + 20 + 25 (capped) + 25 (capped)
		await vi.advanceTimersByTimeAsync(79);
		expect(fake.calls).toHaveLength(4);
		await vi.advanceTimersByTimeAsync(1);
		await result;
		expect(fake.calls).toHaveLength(5);

		const once = fakeFetch([{ status: 503, repeat: true }]);
		await expect(
			testClient(once.fetch, { retry: { attempts: 1 } }).getArtists(['1']),
		).rejects.toMatchObject({ status: 503 });
		expect(once.calls).toHaveLength(1);
	});
});
