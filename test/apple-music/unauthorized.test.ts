import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppleMusicError } from '../../src/apple-music/index';
import type { AppleMusicTokenRequest } from '../../src/apple-music/index';
import { album, fakeFetch, page, testClient, unsignedToken } from './fixtures';

const OK = { body: page([album()]), repeat: true };
const bearer = (call: { headers: Record<string, string> } | undefined): string | undefined =>
	call?.headers.Authorization;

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
		const result = testClient(fake.fetch, { getToken, retry: { maxAttempts: 3 } }).getAlbum('5001');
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
		const client = testClient(fake.fetch, { getToken, tokenRefreshMarginSeconds: 300 });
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
		const fake = fakeFetch([OK]);
		const getToken = vi.fn(() => 'opaque-token');
		const client = testClient(fake.fetch, { getToken });
		await client.getAlbum('1');
		await client.getAlbum('2');
		expect(getToken).toHaveBeenCalledTimes(1);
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
