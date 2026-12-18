import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppleMusicError } from '../../src/apple-music/index';
import { ConfigError, TimeoutError } from '../../src/core/index';
import { deferred, fakeResponse, heldFetch, platformTurns } from '../core/helpers';
import type { AppleMusicTokenRequest } from '../../src/apple-music/index';
import { album, apiResponse, bearer, fakeFetch, page, testClient, unsignedToken } from './fixtures';

const OK = { body: page([album()]), repeat: true };

/** Lets the client run until it waits on something outside it (a fetch, the supplier, a
 *  timer): turns of the platform's macrotask queue, so no count of awaits inside the client is
 *  assumed. */
const idle = (): Promise<void> => platformTurns();

afterEach(() => {
	vi.useRealTimers();
});

describe('apple-music 401 lane', () => {
	it('renews once and repeats the request with the new token', async () => {
		const fake = fakeFetch([{ status: 401 }, OK]);
		const getToken = vi.fn((request: AppleMusicTokenRequest) =>
			request.reason === 'unauthorized' ? 'token-new' : 'token-old',
		);
		await expect(testClient(fake.fetch, { getToken }).getAlbum('5001')).resolves.toMatchObject({
			id: '5001',
		});
		expect(fake.calls.map(bearer)).toEqual(['Bearer token-old', 'Bearer token-new']);
		expect(getToken.mock.calls).toEqual([
			[{ reason: 'initial' }],
			[{ reason: 'unauthorized', rejectedToken: 'token-old' }],
		]);
	});

	it('throws at once for a static token', async () => {
		const fake = fakeFetch([{ status: 401, repeat: true }]);
		const failure = await testClient(fake.fetch, { token: 'token-static' })
			.getAlbum('5001')
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AppleMusicError);
		expect((failure as AppleMusicError).status).toBe(401);
		expect((failure as AppleMusicError).message).not.toContain('token-static');
		expect(fake.calls).toHaveLength(1);
	});

	it('throws after one call when getToken hands back the rejected token or fails', async () => {
		const same = fakeFetch([{ status: 401, repeat: true }]);
		await expect(
			testClient(same.fetch, { getToken: () => 'token-same' }).getAlbum('5001'),
		).rejects.toMatchObject({ status: 401 });
		expect(same.calls).toHaveLength(1);

		const failing = fakeFetch([{ status: 401, repeat: true }]);
		const getToken = vi.fn(async (request: AppleMusicTokenRequest) => {
			if (request.reason === 'unauthorized') throw new Error('signing service down');
			return 'token-old';
		});
		await expect(testClient(failing.fetch, { getToken }).getAlbum('5001')).rejects.toMatchObject({
			status: 401,
		});
		expect(failing.calls).toHaveLength(1);
	});

	it('throws after two calls when the renewed token is rejected too', async () => {
		const fake = fakeFetch([{ status: 401, repeat: true }]);
		const getToken = vi.fn((request: AppleMusicTokenRequest) =>
			request.reason === 'unauthorized' ? 'token-new' : 'token-old',
		);
		await expect(testClient(fake.fetch, { getToken }).getAlbum('5001')).rejects.toMatchObject({
			status: 401,
		});
		expect(fake.calls).toHaveLength(2);
		expect(getToken.mock.calls.filter(([request]) => request.reason === 'unauthorized')).toHaveLength(1);
	});

	it('does not spend a retry attempt on the renewal', async () => {
		vi.useFakeTimers();
		const fake = fakeFetch([{ status: 401 }, { status: 503 }, { status: 503 }, OK]);
		const getToken = (request: AppleMusicTokenRequest): string =>
			request.reason === 'unauthorized' ? 'token-new' : 'token-old';
		const result = testClient(fake.fetch, { getToken, retry: { attempts: 3 } }).getAlbum('5001');
		await vi.advanceTimersByTimeAsync(5000);
		await expect(result).resolves.toMatchObject({ id: '5001' });
		expect(fake.calls).toHaveLength(4);
	});

	it('shares one renewal between concurrent 401s for the same token', async () => {
		const fake = fakeFetch([
			{ match: (url) => !url.includes('never'), status: 401 },
			{ status: 401 },
			{ status: 401 },
			{ status: 401 },
			{ status: 401 },
			OK,
		]);
		let signed = 0;
		const getToken = vi.fn(async (request: AppleMusicTokenRequest) => {
			if (request.reason !== 'unauthorized') return 'token-old';
			await Promise.resolve();
			return `token-new-${++signed}`;
		});
		const client = testClient(fake.fetch, { getToken });
		await Promise.all(['1', '2', '3', '4', '5'].map((id) => client.getAlbum(id)));
		expect(getToken.mock.calls.filter(([request]) => request.reason === 'unauthorized')).toHaveLength(1);
		expect(getToken.mock.calls.filter(([request]) => request.reason === 'initial')).toHaveLength(1);
		expect(fake.calls.slice(0, 5).map(bearer)).toEqual(Array(5).fill('Bearer token-old'));
		expect(fake.calls.slice(5).map(bearer)).toEqual(Array(5).fill('Bearer token-new-1'));
	});

	it('asks getToken once for several requests, not per request', async () => {
		const fake = fakeFetch([OK]);
		const getToken = vi.fn(async () => 'token-a');
		const client = testClient(fake.fetch, { getToken });
		await client.getAlbum('1');
		await client.getAlbum('2');
		await client.getAlbum('3');
		expect(getToken.mock.calls).toEqual([[{ reason: 'initial' }]]);
		expect(fake.calls.map(bearer)).toEqual(Array(3).fill('Bearer token-a'));
	});

	it('rejects the request when the initial ask fails, and asks again for the next one', async () => {
		const fake = fakeFetch([OK]);
		const getToken = vi
			.fn<(request: AppleMusicTokenRequest) => Promise<string>>()
			.mockRejectedValueOnce(new Error('offline'))
			.mockResolvedValue('token-a');
		const client = testClient(fake.fetch, { getToken });
		await expect(client.getAlbum('1')).rejects.toThrow('offline');
		expect(fake.calls).toHaveLength(0);
		await expect(client.getAlbum('1')).resolves.not.toBeNull();
	});

	it('re-asks for a token inside the refresh margin', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		const now = Math.floor(Date.now() / 1000);
		const first = unsignedToken({ iss: 'TEAM000001', iat: now, exp: now + 1000 }, 'first');
		const second = unsignedToken({ iss: 'TEAM000001', iat: now, exp: now + 100_000 }, 'second');
		const fake = fakeFetch([OK]);
		const getToken = vi.fn((request: AppleMusicTokenRequest) =>
			request.reason === 'initial' ? first : second,
		);
		const client = testClient(fake.fetch, { getToken, tokenRefreshMarginMs: 300_000 });
		await client.getAlbum('1');
		vi.setSystemTime(Date.now() + 699_000);
		await client.getAlbum('2');
		expect(getToken).toHaveBeenCalledTimes(1);
		vi.setSystemTime(Date.now() + 2000);
		await client.getAlbum('3');
		await client.getAlbum('4');
		expect(getToken.mock.calls).toEqual([[{ reason: 'initial' }], [{ reason: 'expiring' }]]);
		expect(fake.calls.map(bearer)).toEqual([
			`Bearer ${first}`,
			`Bearer ${first}`,
			`Bearer ${second}`,
			`Bearer ${second}`,
		]);
	});

	it('keeps the held token when an expiring re-ask fails and waits 60 s before the next', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		const now = Math.floor(Date.now() / 1000);
		const held = unsignedToken({ iat: now, exp: now + 200 });
		const fake = fakeFetch([OK]);
		const getToken = vi.fn(async (request: AppleMusicTokenRequest) => {
			if (request.reason === 'expiring') throw new Error('signing service down');
			return held;
		});
		const client = testClient(fake.fetch, { getToken });
		await client.getAlbum('1');
		await client.getAlbum('2');
		await client.getAlbum('3');
		expect(getToken).toHaveBeenCalledTimes(2);
		expect(fake.calls.map(bearer)).toEqual(Array(3).fill(`Bearer ${held}`));
		vi.setSystemTime(Date.now() + 59_000);
		await client.getAlbum('4');
		expect(getToken).toHaveBeenCalledTimes(2);
		vi.setSystemTime(Date.now() + 1000);
		await client.getAlbum('5');
		expect(getToken).toHaveBeenCalledTimes(3);
	});

	it('uses a token whose payload does not decode until Apple rejects it', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		const fake = fakeFetch([{ match: '/albums/3', status: 401 }, OK]);
		const getToken = vi.fn((request: AppleMusicTokenRequest) =>
			request.reason === 'unauthorized' ? 'opaque-token-renewed' : 'opaque-token',
		);
		const client = testClient(fake.fetch, { getToken });
		await client.getAlbum('1');
		// No exp to read: a day later it is still the token, without asking.
		vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
		await client.getAlbum('2');
		expect(getToken).toHaveBeenCalledTimes(1);
		await client.getAlbum('3');
		expect(getToken.mock.calls).toEqual([
			[{ reason: 'initial' }],
			[{ reason: 'unauthorized', rejectedToken: 'opaque-token' }],
		]);
		expect(fake.calls.map(bearer)).toEqual([
			'Bearer opaque-token',
			'Bearer opaque-token',
			'Bearer opaque-token',
			'Bearer opaque-token-renewed',
		]);
	});

	it('reports a rejected token once, with whether it was renewed', async () => {
		const onUnauthorized = vi.fn();
		const renewed = fakeFetch([{ status: 401 }, { status: 401 }, OK]);
		const getToken = (request: AppleMusicTokenRequest): string =>
			request.reason === 'unauthorized' ? 'token-new' : 'token-old';
		const client = testClient(renewed.fetch, { getToken, onUnauthorized });
		await Promise.all([client.getAlbum('1'), client.getAlbum('2')]);
		expect(onUnauthorized.mock.calls).toEqual([
			[
				{
					rejectedToken: 'token-old',
					path: expect.stringMatching(/^\/albums\/[12]$/) as string,
					renewed: true,
				},
			],
		]);

		const stuck = vi.fn();
		const dead = fakeFetch([{ status: 401, repeat: true }]);
		const staticClient = testClient(dead.fetch, { token: 'token-static', onUnauthorized: stuck });
		await expect(staticClient.getAlbum('1')).rejects.toMatchObject({ status: 401 });
		await expect(staticClient.getAlbum('2')).rejects.toMatchObject({ status: 401 });
		expect(stuck.mock.calls).toEqual([
			[{ rejectedToken: 'token-static', path: '/albums/1', renewed: false }],
		]);
	});
});

describe('apple-music token: what a supplier or a config hands over', () => {
	it.each([[''], ['   '], [undefined], [5], [null]])(
		'refuses a supplier that resolves with %j as a ConfigError, sends nothing and asks again next time',
		async (value) => {
			const fake = fakeFetch([OK]);
			let calls = 0;
			// A plain function: what it returns is what the client sees.
			function getToken(): Promise<string> {
				calls++;
				return Promise.resolve((calls === 1 ? value : 'token-good') as string);
			}
			const client = testClient(fake.fetch, { getToken });
			await expect(client.getAlbum('1')).rejects.toBeInstanceOf(ConfigError);
			expect(fake.calls).toHaveLength(0);
			await expect(client.getAlbum('1')).resolves.toMatchObject({ id: '5001' });
			expect(fake.calls.map(bearer)).toEqual(['Bearer token-good']);
		},
	);

	it('sends a token read from a file without its line break, static or supplied', async () => {
		const fake = fakeFetch([OK]);
		await testClient(fake.fetch, { token: 'tokentoken\n' }).getAlbum('1');
		const supplied = fakeFetch([OK]);
		await testClient(supplied.fetch, { getToken: () => '  supplied-token\r\n' }).getAlbum('1');
		expect(bearer(fake.calls[0])).toBe('Bearer tokentoken');
		expect(bearer(supplied.calls[0])).toBe('Bearer supplied-token');
	});

	it('asks for a new token when exactly the refresh margin is left', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		const now = Math.floor(Date.now() / 1000);
		const first = unsignedToken({ exp: now + 1000 }, 'first');
		const second = unsignedToken({ exp: now + 100_000 }, 'second');
		const fake = fakeFetch([OK]);
		const getToken = vi.fn((request: AppleMusicTokenRequest) =>
			request.reason === 'initial' ? first : second,
		);
		const client = testClient(fake.fetch, { getToken, tokenRefreshMarginMs: 300_000 });
		await client.getAlbum('1');
		vi.setSystemTime(Date.now() + 700_000);
		await client.getAlbum('2');
		expect(getToken.mock.calls).toEqual([[{ reason: 'initial' }], [{ reason: 'expiring' }]]);
	});
});

describe('apple-music token: pacing of the expiring ask', () => {
	it('asks at most once a minute while the supplier keeps answering with an in-margin token', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		const now = Math.floor(Date.now() / 1000);
		// The supplier's own stored copy: 200 s left, inside the default margin of 300 s.
		const stored = unsignedToken({ iat: now, exp: now + 200 });
		const fake = fakeFetch([OK]);
		const getToken = vi.fn(async (_request: AppleMusicTokenRequest) => stored);
		const client = testClient(fake.fetch, { getToken });
		for (const id of ['1', '2', '3', '4']) await client.getAlbum(id);
		expect(getToken.mock.calls).toEqual([[{ reason: 'initial' }], [{ reason: 'expiring' }]]);
		vi.setSystemTime(Date.now() + 59_999);
		await client.getAlbum('5');
		expect(getToken).toHaveBeenCalledTimes(2);
		vi.setSystemTime(Date.now() + 1);
		await client.getAlbum('6');
		await client.getAlbum('7');
		expect(getToken).toHaveBeenCalledTimes(3);
		expect(fake.calls.map(bearer)).toEqual(Array(7).fill(`Bearer ${stored}`));
	});

	it('paces a token whose exp reads as past (a device clock running fast) the same way', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		const now = Math.floor(Date.now() / 1000);
		const expired = unsignedToken({ iat: now - 7200, exp: now - 3600 });
		const fake = fakeFetch([OK]);
		const getToken = vi.fn(async (_request: AppleMusicTokenRequest) => expired);
		const client = testClient(fake.fetch, { getToken });
		for (let id = 1; id <= 10; id++) await client.getAlbum(String(id));
		expect(getToken).toHaveBeenCalledTimes(2);
	});

	it('shares one expiring ask between concurrent requests', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		const now = Math.floor(Date.now() / 1000);
		const old = unsignedToken({ iat: now, exp: now + 200 }, 'old');
		const fresh = unsignedToken({ iat: now, exp: now + 100_000 }, 'fresh');
		const gate = deferred<string>();
		const fake = fakeFetch([OK]);
		const getToken = vi.fn((request: AppleMusicTokenRequest) =>
			request.reason === 'initial' ? old : gate.promise,
		);
		const client = testClient(fake.fetch, { getToken });
		await client.getAlbum('1');
		const three = Promise.all(['2', '3', '4'].map((id) => client.getAlbum(id)));
		await idle();
		expect(fake.calls).toHaveLength(1);
		gate.resolve(fresh);
		await three;
		expect(getToken.mock.calls).toEqual([[{ reason: 'initial' }], [{ reason: 'expiring' }]]);
		expect(fake.calls.slice(1).map(bearer)).toEqual(Array(3).fill(`Bearer ${fresh}`));
	});

	it('is not held back for longer than the interval by a clock that was set back', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		const now = Math.floor(Date.now() / 1000);
		const stored = unsignedToken({ iat: now - 90_000, exp: now - 86_400 });
		const fake = fakeFetch([OK]);
		const getToken = vi.fn(async (_request: AppleMusicTokenRequest) => stored);
		const client = testClient(fake.fetch, { getToken });
		await client.getAlbum('1');
		await client.getAlbum('2');
		expect(getToken).toHaveBeenCalledTimes(2);
		vi.setSystemTime(Date.now() - 3_600_000);
		await client.getAlbum('3');
		expect(getToken).toHaveBeenCalledTimes(3);
	});
});

describe('apple-music token: a supplier that does not settle', () => {
	it('rejects every waiting request with TimeoutError, holds no slot, and asks again for the next', async () => {
		vi.useFakeTimers();
		const fake = fakeFetch([OK]);
		let hang = true;
		const getToken = vi.fn((_request: AppleMusicTokenRequest): string | Promise<string> =>
			hang ? new Promise<string>(() => {}) : 'token-a',
		);
		const client = testClient(fake.fetch, { getToken, timeoutMs: 1000, concurrency: 2 });
		const settled: unknown[] = [];
		for (const id of ['1', '2', '3', '4']) {
			client.getAlbum(id).then(
				() => settled.push('ok'),
				(error: unknown) => settled.push(error),
			);
		}
		await vi.advanceTimersByTimeAsync(999);
		expect(settled).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(settled).toHaveLength(4);
		for (const error of settled) {
			expect(error).toBeInstanceOf(TimeoutError);
			expect(error).toMatchObject({ provider: 'apple-music', timeoutMs: 1000 });
			expect((error as Error).message).toContain('getToken');
		}
		// One supplier call for the four of them, and nothing was sent.
		expect(getToken).toHaveBeenCalledTimes(1);
		expect(fake.calls).toHaveLength(0);

		hang = false;
		await expect(client.getAlbum('5')).resolves.toMatchObject({ id: '5001' });
		expect(getToken.mock.calls).toEqual([[{ reason: 'initial' }], [{ reason: 'initial' }]]);
	});

	it('sends the held token when an expiring ask hangs until its deadline', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		const now = Math.floor(Date.now() / 1000);
		const old = unsignedToken({ iat: now, exp: now + 200 }, 'old');
		const fake = fakeFetch([OK]);
		const getToken = vi.fn((request: AppleMusicTokenRequest): string | Promise<string> =>
			request.reason === 'initial' ? old : new Promise<string>(() => {}),
		);
		const client = testClient(fake.fetch, { getToken, tokenTimeoutMs: 5000 });
		await client.getAlbum('1');
		const waiting = client.getAlbum('2');
		await vi.advanceTimersByTimeAsync(4999);
		expect(fake.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		// Still the best there is: Apple decides whether it has run out.
		await expect(waiting).resolves.toMatchObject({ id: '5001' });
		expect(fake.calls.map(bearer)).toEqual([`Bearer ${old}`, `Bearer ${old}`]);
		// Paced like any other expiring ask: the next request does not wait again.
		await client.getAlbum('3');
		expect(getToken).toHaveBeenCalledTimes(2);
	});

	it('takes tokenTimeoutMs from the request timeout by default and from the option when given', async () => {
		vi.useFakeTimers();
		const getToken = (): Promise<string> => new Promise<string>(() => {});
		const byDefault = testClient(fakeFetch([OK]).fetch, { getToken, timeoutMs: 300 })
			.getAlbum('1')
			.catch((error: unknown) => error);
		const byOption = testClient(fakeFetch([OK]).fetch, { getToken, timeoutMs: 300, tokenTimeoutMs: 50 })
			.getAlbum('1')
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(50);
		await expect(byOption).resolves.toMatchObject({ name: 'TimeoutError', timeoutMs: 50 });
		await vi.advanceTimersByTimeAsync(250);
		await expect(byDefault).resolves.toMatchObject({ name: 'TimeoutError', timeoutMs: 300 });
	});

	it('does not hold a slot while the supplier is asked', async () => {
		const held = heldFetch();
		const gate = deferred<string>();
		const slow = testClient(held.fetch, { getToken: () => gate.promise, concurrency: 1 });
		const first = slow.getAlbum('1');
		const second = slow.getAlbum('2');
		await idle();
		expect(held.calls).toHaveLength(0);
		gate.resolve('token-a');
		await idle();
		// Both waited for the token; only then did the first take the single slot.
		expect(held.calls).toHaveLength(1);
		held.calls[0]?.respond(fakeResponse({ body: page([album()]) }));
		await idle();
		held.calls[1]?.respond(fakeResponse({ body: page([album()]) }));
		await Promise.all([first, second]);
		expect(held.calls.map((call) => call.init?.headers?.Authorization)).toEqual([
			'Bearer token-a',
			'Bearer token-a',
		]);
	});

	it('surfaces the 401 when the supplier hangs during a renewal', async () => {
		vi.useFakeTimers();
		const fake = fakeFetch([{ status: 401, repeat: true }]);
		const getToken = (request: AppleMusicTokenRequest): string | Promise<string> =>
			request.reason === 'unauthorized' ? new Promise<string>(() => {}) : 'token-old';
		const failure = testClient(fake.fetch, { getToken, timeoutMs: 1000 })
			.getAlbum('1')
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(1000);
		await expect(failure).resolves.toMatchObject({ name: 'AppleMusicError', status: 401 });
		expect(fake.calls).toHaveLength(1);
	});

	it('passes the supplier own failure through unchanged', async () => {
		const boom = new TimeoutError('the signing service timed out', { timeoutMs: 7 });
		const client = testClient(fakeFetch([OK]).fetch, {
			getToken: () => {
				throw boom;
			},
		});
		await expect(client.getAlbum('1')).rejects.toBe(boom);
	});
});

describe('apple-music token: the rejected token and the two renewal races', () => {
	it('drops a rejected token when no replacement arrives: the next request asks anew', async () => {
		const fake = fakeFetch([{ status: 401 }, OK]);
		let vended = 0;
		const getToken = vi.fn(async (request: AppleMusicTokenRequest) => {
			if (request.reason === 'unauthorized') throw new Error('signing service down');
			return ++vended === 1 ? 'token-old' : 'token-b';
		});
		const client = testClient(fake.fetch, { getToken });
		await expect(client.getAlbum('1')).rejects.toMatchObject({ status: 401 });
		// Its `exp` does not say it was rejected: kept, it would go out again here.
		await expect(client.getAlbum('2')).resolves.toMatchObject({ id: '5001' });
		expect(getToken.mock.calls.map(([request]) => request.reason)).toEqual([
			'initial',
			'unauthorized',
			'initial',
		]);
		expect(fake.calls.map(bearer)).toEqual(['Bearer token-old', 'Bearer token-b']);
	});

	it('drops it as well when the supplier hands the rejected token back', async () => {
		const fake = fakeFetch([{ status: 401 }, OK]);
		let asked = 0;
		const getToken = vi.fn(async (_request: AppleMusicTokenRequest) =>
			++asked <= 2 ? 'token-old' : 'token-b',
		);
		const client = testClient(fake.fetch, { getToken });
		await expect(client.getAlbum('1')).rejects.toMatchObject({ status: 401 });
		await expect(client.getAlbum('2')).resolves.not.toBeNull();
		expect(fake.calls.map(bearer)).toEqual(['Bearer token-old', 'Bearer token-b']);
	});

	it('repeats a late 401 for an already replaced token with the new one, without a second renewal', async () => {
		const held = heldFetch();
		const getToken = vi.fn(async (request: AppleMusicTokenRequest) =>
			request.reason === 'unauthorized' ? 'token-new' : 'token-old',
		);
		const client = testClient(held.fetch, { getToken, concurrency: 2 });
		const first = client.getAlbum('1');
		const second = client.getAlbum('2');
		await idle();
		expect(held.calls).toHaveLength(2);
		// The first 401 is renewed and its repeat answered before the second 401 arrives.
		held.calls[0]?.respond(apiResponse({ status: 401 }));
		await idle();
		expect(held.calls).toHaveLength(3);
		held.calls[2]?.respond(fakeResponse({ body: page([album()]) }));
		await first;
		held.calls[1]?.respond(apiResponse({ status: 401 }));
		await idle();
		expect(held.calls).toHaveLength(4);
		held.calls[3]?.respond(fakeResponse({ body: page([album()]) }));
		await second;
		expect(getToken.mock.calls.map(([request]) => request.reason)).toEqual(['initial', 'unauthorized']);
		expect(held.calls.map((call) => call.init?.headers?.Authorization)).toEqual([
			'Bearer token-old',
			'Bearer token-old',
			'Bearer token-new',
			'Bearer token-new',
		]);
	});

	it('sends a request that waited for its slot with the token held by then, not the one it queued with', async () => {
		const held = heldFetch();
		const getToken = vi.fn(async (request: AppleMusicTokenRequest) =>
			request.reason === 'unauthorized' ? 'token-new' : 'token-old',
		);
		const client = testClient(held.fetch, { getToken, concurrency: 1 });
		const all = Promise.all(['1', '2', '3'].map((id) => client.getAlbum(id)));
		await idle();
		expect(held.calls).toHaveLength(1);
		// The first is rejected; its slot goes to the second before the renewal has an answer.
		held.calls[0]?.respond(apiResponse({ status: 401 }));
		await idle();
		expect(held.calls).toHaveLength(2);
		// The third queued with the old token as well. By the time its slot comes the renewal
		// is done, and it must not spend a request on a token known to be rejected.
		held.calls[1]?.respond(fakeResponse({ body: page([album()]) }));
		await idle();
		expect(held.calls).toHaveLength(3);
		expect(held.calls[2]?.url).toContain('/albums/3');
		expect(held.calls[2]?.init?.headers?.Authorization).toBe('Bearer token-new');
		held.calls[2]?.respond(fakeResponse({ body: page([album()]) }));
		await idle();
		held.calls[3]?.respond(fakeResponse({ body: page([album()]) }));
		await all;
		expect(held.calls).toHaveLength(4);
		expect(getToken).toHaveBeenCalledTimes(2);
	});

	it.each(['recheck', 'expiring'] as const)(
		'keeps the renewed token over a late answer of an older %s ask',
		async (reason) => {
			const inSeconds = (seconds: number): number => Math.floor(Date.now() / 1000) + seconds;
			const day = 86_400;
			// Inside the default refresh margin for an `expiring` ask, far from it for a `recheck`.
			const old = unsignedToken({ exp: inSeconds(reason === 'expiring' ? 60 : 30 * day) }, 'old');
			const renewed = unsignedToken({ exp: inSeconds(30 * day) }, 'new');
			const late = deferred<string>();
			const getToken = vi.fn((request: AppleMusicTokenRequest): string | Promise<string> => {
				if (request.reason === 'initial') return old;
				return request.reason === 'unauthorized' ? renewed : late.promise;
			});
			const held = heldFetch();
			const client = testClient(held.fetch, {
				getToken,
				...(reason === 'recheck' ? { tokenFreshness: 'supplier' } : {}),
			});
			const first = client.getAlbum('1');
			await idle();
			const second = client.getAlbum('2');
			await idle();
			held.calls[0]?.respond(apiResponse({ status: 401 }));
			await idle();
			late.resolve(old);
			await idle();
			const third = client.getAlbum('3');
			await idle();
			for (const call of held.calls.slice(1)) {
				const rejected = call.init?.headers?.Authorization === `Bearer ${old}`;
				call.respond(
					rejected ? apiResponse({ status: 401 }) : fakeResponse({ body: page([album()]) }),
				);
			}
			await idle();
			for (const call of held.calls.slice(1)) call.respond(fakeResponse({ body: page([album()]) }));
			await Promise.all([first, second, third]);
			const sentFor = (id: string) =>
				held.calls
					.filter((call) => call.url.endsWith(`/albums/${id}`))
					.map((call) => call.init?.headers?.Authorization);
			expect(sentFor('3')).toEqual([`Bearer ${renewed}`]);
			expect(getToken.mock.calls.map(([request]) => request.reason)).toEqual([
				'initial',
				reason,
				'unauthorized',
			]);
		},
	);

	it('does not send a queued request with a token whose renewal is under way, and holds no slot while it waits', async () => {
		const held = heldFetch();
		const gate = deferred<string>();
		const getToken = vi.fn((request: AppleMusicTokenRequest): string | Promise<string> =>
			request.reason === 'unauthorized' ? gate.promise : 'token-old',
		);
		const client = testClient(held.fetch, { getToken, concurrency: 1 });
		const all = Promise.all(['1', '2', '3'].map((id) => client.getAlbum(id)));
		await idle();
		held.calls[0]?.respond(apiResponse({ status: 401 }));
		await idle();
		// The second had its slot before the renewal began; it is rejected as well.
		expect(held.calls).toHaveLength(2);
		held.calls[1]?.respond(apiResponse({ status: 401 }));
		await idle();
		// The third reaches its slot while the supplier is still asked: nothing goes out.
		expect(held.calls).toHaveLength(2);
		// The slot is free meanwhile: a client-independent request would not be needed to
		// show it, the three repeats below each get it in turn.
		gate.resolve('token-new');
		for (let index = 2; index < 5; index++) {
			await idle();
			expect(held.calls).toHaveLength(index + 1);
			held.calls[index]?.respond(fakeResponse({ body: page([album()]) }));
		}
		await all;
		expect(held.calls.map((call) => call.init?.headers?.Authorization)).toEqual([
			'Bearer token-old',
			'Bearer token-old',
			'Bearer token-new',
			'Bearer token-new',
			'Bearer token-new',
		]);
		expect(getToken.mock.calls.map(([request]) => request.reason)).toEqual(['initial', 'unauthorized']);
	});

	it('makes a request that starts during a renewal wait for it instead of asking the supplier itself', async () => {
		const held = heldFetch();
		const gate = deferred<string>();
		const getToken = vi.fn((request: AppleMusicTokenRequest): string | Promise<string> =>
			request.reason === 'unauthorized' ? gate.promise : 'token-old',
		);
		const client = testClient(held.fetch, { getToken, concurrency: 2 });
		const first = client.getAlbum('1');
		await idle();
		held.calls[0]?.respond(apiResponse({ status: 401 }));
		await idle();
		// The renewal is under way and no token is held.
		const second = client.getAlbum('2');
		await idle();
		expect(held.calls).toHaveLength(1);
		expect(getToken.mock.calls.map(([request]) => request.reason)).toEqual(['initial', 'unauthorized']);
		gate.resolve('token-new');
		await idle();
		expect(held.calls).toHaveLength(3);
		for (const call of held.calls.slice(1)) call.respond(fakeResponse({ body: page([album()]) }));
		await Promise.all([first, second]);
		expect(getToken.mock.calls.map(([request]) => request.reason)).toEqual(['initial', 'unauthorized']);
		expect(held.calls.slice(1).map((call) => call.init?.headers?.Authorization)).toEqual([
			'Bearer token-new',
			'Bearer token-new',
		]);
	});
});
