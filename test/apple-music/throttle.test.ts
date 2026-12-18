import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppleMusicRateLimitError } from '../../src/apple-music/index';
import { album, artist, fakeFetch, page, testClient } from './fixtures';

const OK = { body: page([album()]), repeat: true };

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
});

afterEach(() => {
	vi.useRealTimers();
});

/** Settles `promise` into a value or the error it rejects with, so an unhandled rejection
 *  cannot occur while the test moves time. */
function settled(promise: Promise<unknown>): Promise<unknown> {
	return promise.catch((error: unknown) => error);
}

describe('apple-music throttle: one pause for the client', () => {
	it('holds every queued request back for the Retry-After of a 429, not only the one it answered', async () => {
		const fake = fakeFetch([{ match: '/albums/1', status: 429, headers: { 'Retry-After': '2' } }, OK]);
		const client = testClient(fake.fetch, { concurrency: 1 });
		const first = client.getAlbum('1');
		const second = client.getAlbum('2');
		const third = client.getAlbum('3');
		await vi.advanceTimersByTimeAsync(1999);
		// Per request, the second and the third would have gone out at once.
		expect(fake.paths()).toEqual(['/us/albums/1']);
		await vi.advanceTimersByTimeAsync(1);
		await Promise.all([first, second, third]);
		expect(fake.paths().slice(1).sort()).toEqual(['/us/albums/1', '/us/albums/2', '/us/albums/3']);
	});

	it('holds back a request that arrives during the pause of a 503', async () => {
		const fake = fakeFetch([{ match: '/albums/1', status: 503, headers: { 'Retry-After': '3' } }, OK]);
		const client = testClient(fake.fetch);
		const first = client.getAlbum('1');
		await vi.advanceTimersByTimeAsync(1000);
		const late = client.getAlbum('2');
		await vi.advanceTimersByTimeAsync(1999);
		expect(fake.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		await Promise.all([first, late]);
		expect(fake.calls).toHaveLength(3);
	});

	it('refuses queued and new requests without sending them while a Retry-After above maxDelayMs lasts', async () => {
		const fake = fakeFetch([{ match: '/albums/1', status: 429, headers: { 'Retry-After': '120' } }, OK]);
		const client = testClient(fake.fetch, { concurrency: 1 });
		const first = settled(client.getAlbum('1'));
		const queued = settled(client.getAlbum('2'));
		await vi.advanceTimersByTimeAsync(0);
		expect(await first).toMatchObject({ status: 429, retryAfterMs: 120_000 });
		const refused = (await queued) as AppleMusicRateLimitError;
		expect(refused).toBeInstanceOf(AppleMusicRateLimitError);
		expect(refused).toMatchObject({
			provider: 'apple-music',
			status: 429,
			path: '/albums/2',
			storefront: 'us',
			retryAfterMs: 120_000,
		});
		expect(refused.message).toBe(
			'apple-music: not sent, every request is paused after HTTP 429 on /albums/2',
		);
		// A new call is refused before it queues, with what is left of the pause.
		await vi.advanceTimersByTimeAsync(20_000);
		await expect(client.getArtist('9001')).rejects.toMatchObject({ status: 429, retryAfterMs: 100_000 });
		expect(fake.calls).toHaveLength(1);
		// After the pause, requests go out again.
		await vi.advanceTimersByTimeAsync(100_000);
		await expect(client.getAlbum('2')).resolves.toMatchObject({ id: '5001' });
		expect(fake.calls).toHaveLength(2);
	});

	it('refuses with the status that started the pause: a 503', async () => {
		const fake = fakeFetch([{ status: 503, headers: { 'Retry-After': '60' } }]);
		const client = testClient(fake.fetch);
		await expect(client.getAlbum('1')).rejects.toMatchObject({ name: 'AppleMusicError', status: 503 });
		const refused = await settled(client.getAlbum('2'));
		expect(refused).toBeInstanceOf(AppleMusicRateLimitError);
		expect(refused).toMatchObject({
			status: 503,
			message: 'apple-music: not sent, every request is paused after HTTP 503 on /albums/2',
		});
		expect(fake.calls).toHaveLength(1);
	});

	it('doubles an unnamed pause per throttle answer of the client and refuses once it passes maxDelayMs', async () => {
		const fake = fakeFetch([{ status: 429, repeat: true }]);
		const client = testClient(fake.fetch, { retry: { attempts: 1, baseDelayMs: 100, maxDelayMs: 300 } });
		await expect(client.getAlbum('1')).rejects.toMatchObject({ status: 429 });
		// 100 ms: waited out by the next call.
		const second = settled(client.getAlbum('2'));
		await vi.advanceTimersByTimeAsync(99);
		expect(fake.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(await second).toMatchObject({ status: 429 });
		expect(fake.calls).toHaveLength(2);
		// 200 ms, still waited out.
		const third = settled(client.getAlbum('3'));
		await vi.advanceTimersByTimeAsync(200);
		expect(await third).toMatchObject({ status: 429 });
		expect(fake.calls).toHaveLength(3);
		// 400 ms is more than a request waits: refused at once, nothing sent.
		await expect(client.getAlbum('4')).rejects.toMatchObject({ status: 429, retryAfterMs: 400 });
		expect(fake.calls).toHaveLength(3);
	});

	it('starts the doubling again after an answer that is no throttle answer', async () => {
		const fake = fakeFetch([
			{ match: '/albums/1', status: 429 },
			{ match: '/albums/2', status: 429 },
			{ match: '/albums/3', body: page([album({ id: '3' })]) },
			{ match: '/albums/4', status: 429 },
			OK,
		]);
		const client = testClient(fake.fetch, { retry: { attempts: 1, baseDelayMs: 100 } });
		await expect(client.getAlbum('1')).rejects.toMatchObject({ status: 429 });
		await vi.advanceTimersByTimeAsync(100);
		await expect(client.getAlbum('2')).rejects.toMatchObject({ status: 429 });
		await vi.advanceTimersByTimeAsync(200);
		await client.getAlbum('3');
		await expect(client.getAlbum('4')).rejects.toMatchObject({ status: 429 });
		// 100 ms again, not 400.
		const fifth = client.getAlbum('5');
		await vi.advanceTimersByTimeAsync(99);
		expect(fake.calls).toHaveLength(4);
		await vi.advanceTimersByTimeAsync(1);
		await expect(fifth).resolves.toMatchObject({ id: '5001' });
	});

	it('cuts every pause to maxDelayMs under onLongRetryAfter: clamp, and waits it out', async () => {
		const fake = fakeFetch([{ match: '/albums/1', status: 429, headers: { 'Retry-After': '120' } }, OK]);
		const client = testClient(fake.fetch, { concurrency: 1, retry: { onLongRetryAfter: 'clamp' } });
		const first = client.getAlbum('1');
		const queued = client.getAlbum('2');
		await vi.advanceTimersByTimeAsync(9999);
		expect(fake.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		await expect(Promise.all([first, queued])).resolves.toHaveLength(2);
		expect(fake.calls).toHaveLength(3);
	});

	it('pauses the client for a 429 that retryStatuses does not list, without repeating that request', async () => {
		const fake = fakeFetch([{ match: '/albums/1', status: 429, headers: { 'Retry-After': '1' } }, OK]);
		const client = testClient(fake.fetch, { concurrency: 1, retry: { retryStatuses: [500] } });
		const first = settled(client.getAlbum('1'));
		const second = client.getAlbum('2');
		await vi.advanceTimersByTimeAsync(0);
		expect(await first).toBeInstanceOf(AppleMusicRateLimitError);
		await vi.advanceTimersByTimeAsync(999);
		expect(fake.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		await second;
		expect(fake.paths()).toEqual(['/us/albums/1', '/us/albums/2']);
	});

	it('sends at most 36 requests for 60 reads against a server that keeps answering 429 (180 per request)', async () => {
		const fake = fakeFetch([{ status: 429, repeat: true }]);
		const client = testClient(fake.fetch);
		const reads = Array.from({ length: 60 }, (_, index) => settled(client.getArtist(String(index + 1))));
		await vi.advanceTimersByTimeAsync(60_000);
		const outcomes = await Promise.all(reads);
		expect(outcomes.every((outcome) => outcome instanceof AppleMusicRateLimitError)).toBe(true);
		// Six at a time; each pause doubles from 500 ms until it passes the 10 s a request waits.
		expect(fake.calls.length).toBeLessThanOrEqual(36);
	});

	it('serves a request that joined a read during the pause once the pause is over', async () => {
		const fake = fakeFetch([
			{ match: '/artists/1', status: 429, headers: { 'Retry-After': '1' } },
			{ body: page([artist({ id: '1' })]), repeat: true },
		]);
		const client = testClient(fake.fetch);
		const first = client.getArtist('1');
		await vi.advanceTimersByTimeAsync(500);
		const joined = client.getArtist('1', { priority: 'high' });
		await vi.advanceTimersByTimeAsync(500);
		await expect(Promise.all([first, joined])).resolves.toEqual([
			expect.objectContaining({ id: '1' }),
			expect.objectContaining({ id: '1' }),
		]);
		expect(fake.calls).toHaveLength(2);
	});
});
