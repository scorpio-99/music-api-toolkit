import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryCache, type FetchLike } from '../../src/core/index';
import { fakeResponse } from '../core/helpers';
import { BASE, album, fakeFetch, page, song, testClient } from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

const HOUR = 3_600_000;

/** Answers `/songs?ids=` with one entry per id asked and `/songs/{id}` with that song; records
 *  each path. */
function songServer(): { fetch: FetchLike; paths: string[] } {
	const paths: string[] = [];
	const fetch: FetchLike = async (url) => {
		const path = url.replace(BASE, '');
		paths.push(path);
		const listed = /[?&]ids=([^&]+)/.exec(path)?.[1];
		const ids = listed === undefined ? [/\/songs\/([^?]+)/.exec(path)?.[1] ?? ''] : listed.split(',');
		return fakeResponse({ body: page(ids.map((id) => song({ id }))) });
	};
	return { fetch, paths };
}

describe('apple-music overlapping reads share what is stored', () => {
	it('answers a single read and a subset of ids from a fresh id-list answer', async () => {
		const server = songServer();
		const client = testClient(server.fetch);
		await client.getSongs(['1', '2']);
		await expect(client.getSong('1')).resolves.toMatchObject({ id: '1' });
		await expect(client.getSongs(['2'])).resolves.toEqual([expect.objectContaining({ id: '2' })]);
		expect(server.paths).toEqual(['/us/songs?ids=1,2']);
	});

	it('asks an id list only for the ids no fresh entry holds', async () => {
		const server = songServer();
		const client = testClient(server.fetch);
		await client.getSong('3');
		await client.getSongs(['1', '2']);
		const songs = await client.getSongs(['4', '2', '3', '1']);
		expect(songs.map((entry) => entry.id)).toEqual(['4', '2', '3', '1']);
		expect(server.paths).toEqual(['/us/songs/3', '/us/songs?ids=1,2', '/us/songs?ids=4']);
	});

	it('asks again where the read does not take a stored answer: refresh, cache: false, expiry', async () => {
		vi.useFakeTimers();
		const server = songServer();
		const client = testClient(server.fetch);
		await client.getSongs(['1', '2']);
		await client.getSong('1', { refresh: true });
		await client.getSong('2', { cache: false });
		await client.getSongs(['1'], { refresh: true });
		expect(server.paths).toEqual(['/us/songs?ids=1,2', '/us/songs/1', '/us/songs/2', '/us/songs?ids=1']);
		// Past the 24 h of a song the id-list answer no longer counts.
		vi.advanceTimersByTime(24 * HOUR);
		await client.getSong('2');
		expect(server.paths.at(-1)).toBe('/us/songs/2');
	});

	it('answers from the newer of the two entries a resource is stored in', async () => {
		vi.useFakeTimers();
		const named = (name: string) => page([song({ id: '1', name }), song({ id: '2', name })]);
		const fake = fakeFetch([
			{ match: '?ids=', body: named('v1') },
			{ match: '/songs/1', body: page([song({ id: '1', name: 'v2' })]) },
			{ match: '?ids=', body: named('v3') },
			{ match: '/songs/1', body: page([song({ id: '1', name: 'v4' })]) },
		]);
		const client = testClient(fake.fetch);
		async function stored(): Promise<(string | undefined)[]> {
			const listed = await client.getSongs(['1', '2']);
			return [(await client.getSong('1'))?.attributes.name, ...listed.map((s) => s.attributes.name)];
		}
		await client.getSongs(['1', '2']);
		vi.advanceTimersByTime(1000);
		await client.getSong('1', { refresh: true });
		await expect(stored()).resolves.toEqual(['v2', 'v2', 'v1']);
		vi.advanceTimersByTime(1000);
		await client.getSongs(['1', '2'], { refresh: true });
		await expect(stored()).resolves.toEqual(['v3', 'v3', 'v3']);
		vi.advanceTimersByTime(1000);
		// A shorter lifetime of the call fetches anew as well.
		await client.getSong('1', { cache: { ttlMs: 500 } });
		vi.advanceTimersByTime(1);
		await expect(client.getSong('1')).resolves.toMatchObject({ attributes: { name: 'v4' } });
		expect(fake.calls).toHaveLength(4);
	});

	it('keeps the 404 of a refresh over an older id-list answer', async () => {
		vi.useFakeTimers();
		const fake = fakeFetch([
			{ match: '?ids=1,2', body: page([song({ id: '1' }), song({ id: '2' })]) },
			{ match: '/songs/1', status: 404 },
		]);
		const client = testClient(fake.fetch);
		await client.getSongs(['1', '2']);
		vi.advanceTimersByTime(1000);
		await expect(client.getSong('1', { refresh: true })).resolves.toBeNull();
		await expect(client.getSong('1')).resolves.toBeNull();
		const listed = await client.getSongs(['1', '2']);
		expect(listed.map((entry) => entry.id)).toEqual(['2']);
		expect(fake.paths()).toEqual(['/us/songs?ids=1,2', '/us/songs/1']);
	});

	it.each([[['1']], [['1', '2']]])(
		'keeps the 404s when every id of the older list %j has one',
		async (ids) => {
			vi.useFakeTimers();
			const fake = fakeFetch([
				{ match: '?ids=', body: page(ids.map((id) => song({ id }))) },
				{ match: '/songs/', status: 404, repeat: true },
			]);
			const client = testClient(fake.fetch);
			await expect(client.getSongs(ids)).resolves.toHaveLength(ids.length);
			vi.advanceTimersByTime(1000);
			for (const id of ids) await client.getSong(id, { refresh: true });
			// Asked for as a list again, the ids would form the key the older list is stored under.
			await expect(client.getSongs(ids)).resolves.toEqual([]);
			expect(fake.calls).toHaveLength(1 + ids.length);
		},
	);

	it('takes a stored answer only for the same storefront, language and relationships', async () => {
		const server = songServer();
		const client = testClient(server.fetch);
		await client.getSongs(['1', '2'], { include: ['artists'] });
		await client.getSong('1');
		await client.getSong('1', { storefront: 'gb', include: ['artists'] });
		await client.getSong('1', { language: 'en-GB', include: ['artists'] });
		await client.getSong('1', { include: ['artists'] });
		expect(server.paths).toEqual([
			'/us/songs?ids=1,2&include=artists',
			'/us/songs/1',
			'/gb/songs/1?include=artists',
			'/us/songs/1?include=artists&l=en-GB',
		]);
	});

	it('does not answer an id from an entry that does not hold it', async () => {
		const fake = fakeFetch([
			{ match: 'ids=1,2', body: page([song({ id: '1' })]) },
			{ match: '/songs/2', status: 404 },
		]);
		const client = testClient(fake.fetch);
		await expect(client.getSongs(['1', '2'])).resolves.toHaveLength(1);
		await expect(client.getSong('2')).resolves.toBeNull();
		expect(fake.paths()).toEqual(['/us/songs?ids=1,2', '/us/songs/2']);
	});

	it('works with an injected cache, through its peek', async () => {
		const server = songServer();
		const cache = createMemoryCache();
		const client = testClient(server.fetch, { cache });
		await client.getSongs(['1', '2']);
		await client.getSong('2');
		expect(server.paths).toEqual(['/us/songs?ids=1,2']);
		cache.clear();
		await client.getSong('2');
		expect(server.paths).toEqual(['/us/songs?ids=1,2', '/us/songs/2']);
	});

	it('keeps the result frozen', async () => {
		const server = songServer();
		const client = testClient(server.fetch);
		await client.getSongs(['1', '2']);
		const answered = await client.getSong('1');
		expect(Object.isFrozen(answered)).toBe(true);
		expect(Object.isFrozen(answered?.attributes)).toBe(true);
	});
});

describe('apple-music default cache', () => {
	it('drops an entry past its lifetime once it is older than ttl.maxStaleMs', async () => {
		vi.useFakeTimers();
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = testClient(fake.fetch);
		await client.getAlbum('5001');
		// 30 h later the album is past its 6 h and past the 24 h a copy is kept for: a call that
		// would accept a 48 h old answer finds none. The memory cache kept it 30 days before.
		vi.advanceTimersByTime(30 * HOUR);
		await client.getAlbum('5001', { cache: { ttlMs: 48 * HOUR } });
		expect(fake.calls).toHaveLength(2);
	});

	it('keeps it while it may still answer: inside ttl.maxStaleMs', async () => {
		vi.useFakeTimers();
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = testClient(fake.fetch, { ttl: { maxStaleMs: 48 * HOUR } });
		await client.getAlbum('5001');
		vi.advanceTimersByTime(30 * HOUR);
		await client.getAlbum('5001', { cache: { ttlMs: 48 * HOUR } });
		expect(fake.calls).toHaveLength(1);
	});
});
