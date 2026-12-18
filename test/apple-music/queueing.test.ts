import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAppleMusicClient } from '../../src/apple-music/index';
import {
	ConfigError,
	NetworkError,
	StalledError,
	TimeoutError,
	createQueueTicket,
	type FetchLike,
} from '../../src/core/index';
import { fakeResponse, heldFetch } from '../core/helpers';
import { album, fakeFetch, page, song, testClient } from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

/** A fetch that never answers (it honours no abort): every request runs into its timeout. */
const hanging: FetchLike = () => new Promise(() => undefined);

function settled(promise: Promise<unknown>): Promise<unknown> {
	return promise.catch((error: unknown) => error);
}

describe('apple-music stall breaker', () => {
	it('refuses what is queued at once after two requests in a row timed out, then sends again', async () => {
		vi.useFakeTimers();
		let answering = false;
		const calls: string[] = [];
		const fetch: FetchLike = (url) => {
			calls.push(url);
			return answering ? Promise.resolve(fakeResponse({ body: page([album()]) })) : hanging(url);
		};
		const client = testClient(fetch, { concurrency: 1, timeoutMs: 1000 });
		const reads = ['1', '2', '3', '4'].map((id) => settled(client.getAlbum(id)));
		await vi.advanceTimersByTimeAsync(2000);
		const [first, second, third, fourth] = await Promise.all(reads);
		expect(first).toBeInstanceOf(TimeoutError);
		expect(second).toBeInstanceOf(TimeoutError);
		// Not sent: without the breaker each would have waited out a timeout of its own.
		expect(third).toBeInstanceOf(StalledError);
		expect(third).toMatchObject({ provider: 'apple-music', retryAfterMs: 10_000 });
		expect((third as StalledError).cause).toBe(second);
		expect(fourth).toBeInstanceOf(StalledError);
		expect(calls).toHaveLength(2);
		// A new call during the cool-down is refused before it queues.
		await expect(client.getAlbum('5')).rejects.toBeInstanceOf(StalledError);
		await vi.advanceTimersByTimeAsync(10_000);
		answering = true;
		await expect(client.getAlbum('6')).resolves.toMatchObject({ id: '5001' });
		expect(calls).toHaveLength(3);
	});

	it('counts a lost connection as a stall and any answer as none', async () => {
		const outcomes: (Error | number)[] = [
			new NetworkError('down', {}),
			500,
			new NetworkError('down', {}),
			200,
			new NetworkError('down', {}),
			new NetworkError('down', {}),
		];
		let sent = 0;
		const fetch: FetchLike = async () => {
			sent++;
			const next = outcomes.shift();
			if (next instanceof Error) throw next;
			return fakeResponse({ status: next ?? 200, body: page([album()]) });
		};
		const client = testClient(fetch, { retry: { attempts: 1 } });
		await expect(client.getAlbum('1')).rejects.toBeInstanceOf(NetworkError);
		await expect(client.getAlbum('2')).rejects.toMatchObject({ status: 500 });
		// The 500 closed the count: one stall, not two in a row.
		await expect(client.getAlbum('3')).rejects.toBeInstanceOf(NetworkError);
		await expect(client.getAlbum('4')).resolves.toMatchObject({ id: '5001' });
		// Two in a row: the next read is refused unsent.
		await expect(client.getAlbum('5')).rejects.toBeInstanceOf(NetworkError);
		await expect(client.getAlbum('6')).rejects.toBeInstanceOf(NetworkError);
		await expect(client.getAlbum('7')).rejects.toBeInstanceOf(StalledError);
		expect(sent).toBe(6);
	});

	it('takes its options and can be switched off', async () => {
		vi.useFakeTimers();
		const calls: string[] = [];
		const fetch: FetchLike = (url) => {
			calls.push(url);
			return hanging(url);
		};
		const off = testClient(fetch, { concurrency: 1, timeoutMs: 1000, stallBreaker: false });
		const reads = ['1', '2', '3'].map((id) => settled(off.getAlbum(id)));
		await vi.advanceTimersByTimeAsync(3000);
		expect((await Promise.all(reads)).every((error) => error instanceof TimeoutError)).toBe(true);
		expect(calls).toHaveLength(3);

		calls.length = 0;
		const once = testClient(fetch, { timeoutMs: 1000, stallBreaker: { failures: 1, cooldownMs: 500 } });
		const failed = settled(once.getAlbum('1'));
		await vi.advanceTimersByTimeAsync(1000);
		expect(await failed).toBeInstanceOf(TimeoutError);
		await expect(once.getAlbum('2')).rejects.toMatchObject({ name: 'StalledError', retryAfterMs: 500 });
		expect(calls).toHaveLength(1);
	});

	it.each([
		[null, '`stallBreaker` must not be null'],
		[{ failures: 0 }, '`stallBreaker.failures` must be a positive integer'],
		[{ cooldownMs: -1 }, '`stallBreaker.cooldownMs` must be a positive number'],
		[{ failure: 2 }, 'unknown option `stallBreaker.failure`'],
		['on', '`stallBreaker` must be an object or false'],
	])('refuses stallBreaker %j with a ConfigError', (stallBreaker, message) => {
		expect(() =>
			createAppleMusicClient({
				token: 'token-static',
				stallBreaker: stallBreaker as unknown as false,
			}),
		).toThrow(ConfigError);
		expect(() =>
			createAppleMusicClient({
				token: 'token-static',
				stallBreaker: stallBreaker as unknown as false,
			}),
		).toThrow(message);
	});
});

describe('apple-music maxQueueMs', () => {
	it('rejects a request that was not sent in time with a queued TimeoutError, without sending it', async () => {
		vi.useFakeTimers();
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 1, maxQueueMs: 1000 });
		const first = client.getAlbum('1');
		const queued = settled(client.getAlbum('2'));
		await vi.advanceTimersByTimeAsync(999);
		expect(held.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		const error = (await queued) as TimeoutError;
		expect(error).toBeInstanceOf(TimeoutError);
		expect(error).toMatchObject({ queued: true, provider: 'apple-music', timeoutMs: 1000 });
		expect(error.message).toBe(
			'apple-music: request not sent within 1000 ms: it was still waiting for its turn',
		);
		held.calls[0]?.respond(fakeResponse({ body: page([album({ id: '1' })]) }));
		await first;
		// The withdrawn request never went out, and left no timer behind.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(held.calls).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('takes a per-call bound over the client one, false included', async () => {
		vi.useFakeTimers();
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 1, maxQueueMs: 1000 });
		void client.getAlbum('1');
		const patient = client.getAlbum('2', { maxQueueMs: false });
		const hurried = settled(client.getAlbum('3', { maxQueueMs: 200 }));
		await vi.advanceTimersByTimeAsync(200);
		expect(await hurried).toMatchObject({ name: 'TimeoutError', queued: true, timeoutMs: 200 });
		await vi.advanceTimersByTimeAsync(5000);
		held.calls[0]?.respond(fakeResponse({ body: page([album({ id: '1' })]) }));
		await vi.advanceTimersByTimeAsync(0);
		held.calls[1]?.respond(fakeResponse({ body: page([album({ id: '2' })]) }));
		await expect(patient).resolves.toMatchObject({ id: '2' });
	});

	it('bounds the wait for a throttle pause as well', async () => {
		vi.useFakeTimers();
		const fake = fakeFetch([
			{ match: '/albums/1', status: 429, headers: { 'Retry-After': '5' } },
			{ body: page([album()]), repeat: true },
		]);
		const client = testClient(fake.fetch, { concurrency: 1, retry: { attempts: 1 } });
		await expect(client.getAlbum('1')).rejects.toMatchObject({ status: 429 });
		const bounded = settled(client.getAlbum('2', { maxQueueMs: 1000 }));
		await vi.advanceTimersByTimeAsync(1000);
		expect(await bounded).toMatchObject({ name: 'TimeoutError', queued: true });
		expect(fake.calls).toHaveLength(1);
	});

	it('does not count the time a request waited towards its timeoutMs', async () => {
		vi.useFakeTimers();
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 1, timeoutMs: 1000 });
		const first = client.getAlbum('1');
		const second = client.getAlbum('2');
		await vi.advanceTimersByTimeAsync(900);
		held.calls[0]?.respond(fakeResponse({ body: page([album({ id: '1' })]) }));
		await first;
		await vi.advanceTimersByTimeAsync(900);
		held.calls[1]?.respond(fakeResponse({ body: page([album({ id: '2' })]) }));
		await expect(second).resolves.toMatchObject({ id: '2' });
	});

	it.each([0, -1, Number.NaN, '1000', null, true])('refuses maxQueueMs %s', async (maxQueueMs) => {
		expect(() =>
			createAppleMusicClient({ token: 'token-static', maxQueueMs: maxQueueMs as unknown as number }),
		).toThrow(ConfigError);
		const client = testClient(fakeFetch([]).fetch);
		if (maxQueueMs === null) return;
		await expect(client.getAlbum('1', { maxQueueMs: maxQueueMs as unknown as number })).rejects.toThrow(
			RangeError,
		);
	});
});

describe('apple-music queue tickets', () => {
	it('keeps the pages of one walk together instead of interleaving them with a later call', async () => {
		const answers: Record<string, unknown> = {
			'/albums/1': page([album({ id: '1' })]),
			'/albums/2': page([album({ id: '2' })]),
		};
		const fetch: FetchLike = async (url) => {
			const path = url.split('/us')[1] as string;
			if (path.startsWith('/albums/1?') || path.startsWith('/albums/2?')) {
				const id = path.slice('/albums/'.length, path.indexOf('?'));
				const resource = {
					...(answers[`/albums/${id}`] as { data: object[] }).data[0],
					relationships: {
						tracks: {
							data: [song({ id: `${id}01` })],
							next: `/v1/catalog/us/albums/${id}/tracks?offset=1`,
						},
					},
				};
				return fakeResponse({ body: page([resource]) });
			}
			return fakeResponse({ body: page([song({ id: `${path.slice(8, 9)}02` })]) });
		};
		const order: string[] = [];
		const recording: FetchLike = (url, init) => {
			order.push(url.split('/us')[1]?.split('?')[0] as string);
			return fetch(url, init);
		};
		const client = testClient(recording, { concurrency: 1 });
		await Promise.all([client.getAlbumTracks('1'), client.getAlbumTracks('2')]);
		// Without the ticket the second album went before the first one's second page.
		expect(order).toEqual(['/albums/1', '/albums/1/tracks', '/albums/2', '/albums/2/tracks']);
	});

	it('keeps the place of an id list for the repeat of one of its chunks', async () => {
		vi.useFakeTimers();
		const order: string[] = [];
		const slow: FetchLike = async (url) => {
			const ids = /[?&]ids=([^&]+)/.exec(url)?.[1];
			const id = ids ?? url.slice(url.lastIndexOf('/') + 1);
			order.push(id);
			await new Promise((resolve) => setTimeout(resolve, 100));
			if (order.length === 1) return fakeResponse({ status: 500 });
			return fakeResponse({ body: page([ids === undefined ? album({ id }) : song({ id })]) });
		};
		const client = testClient(slow, { concurrency: 1, retry: { baseDelayMs: 50 } });
		const listed = client.getSongs(['1', '2', '3'], { chunkSize: 1 });
		await vi.advanceTimersByTimeAsync(10);
		const later = ['7', '8'].map((id) => client.getAlbum(id));
		await vi.advanceTimersByTimeAsync(1000);
		await Promise.all([listed, ...later]);
		// Behind the chunks of its own call that already wait, ahead of every later call.
		expect(order).toEqual(['1', '2', '3', '1', '7', '8']);
	});

	it('keeps the place of a piece of work done in steps that share a ticket', async () => {
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 1 });
		const ticket = createQueueTicket();
		const first = client.getAlbum('1', { ticket });
		const other = client.getAlbum('9');
		await vi.waitFor(() => expect(held.calls).toHaveLength(1));
		held.calls[0]?.respond(fakeResponse({ body: page([album({ id: '1' })]) }));
		await first;
		// The next step of the same work, issued after the other call queued, still goes first.
		const second = client.getAlbum('2', { ticket });
		await vi.waitFor(() => expect(held.calls).toHaveLength(2));
		expect(held.calls[1]?.url).toContain('/albums/2');
		held.calls[1]?.respond(fakeResponse({ body: page([album({ id: '2' })]) }));
		await vi.waitFor(() => expect(held.calls).toHaveLength(3));
		held.calls[2]?.respond(fakeResponse({ body: page([album({ id: '9' })]) }));
		await Promise.all([second, other]);
	});

	it('refuses a ticket that is not one', async () => {
		const client = testClient(fakeFetch([]).fetch);
		const wrong = { kind: 'ticket' } as unknown as ReturnType<typeof createQueueTicket>;
		await expect(client.getAlbum('1', { ticket: wrong })).rejects.toThrow(TypeError);
		await expect(client.getSongs(['1', '2'], { ticket: wrong })).rejects.toThrow(TypeError);
		await expect(client.getAlbumTracks('1', { ticket: wrong })).rejects.toThrow(TypeError);
	});
});
