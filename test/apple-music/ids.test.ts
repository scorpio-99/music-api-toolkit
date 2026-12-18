import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPLE_MUSIC_DEFAULT_CHUNK_SIZES, APPLE_MUSIC_ID_CAPS } from '../../src/apple-music/index';
import type { FetchLike } from '../../src/core/index';
import { fakeResponse } from '../core/helpers';
import {
	apiResponse,
	artist,
	fakeFetch,
	page,
	playlist,
	recordingLogger,
	song,
	testClient,
} from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

function idsOf(url: string): string[] {
	const match = /[?&]ids=([^&]*)/.exec(url);
	return match?.[1] ? match[1].split(',') : [];
}

/** Answers every `ids=` request with one resource per id asked for. */
function echoFetch(
	build: (id: string) => unknown,
	skip: readonly string[] = [],
): { fetch: FetchLike; urls: string[] } {
	const urls: string[] = [];
	const fetch: FetchLike = async (url) => {
		urls.push(url);
		return fakeResponse({
			body: page(
				idsOf(url)
					.filter((id) => !skip.includes(id))
					.map(build),
			),
		});
	};
	return { fetch, urls };
}

const range = (count: number, from = 1): string[] =>
	Array.from({ length: count }, (_, index) => String(from + index));

describe('apple-music id batching', () => {
	it('knows the measured caps and the default chunk sizes', () => {
		expect(APPLE_MUSIC_ID_CAPS).toEqual({
			songs: 300,
			albums: 100,
			'music-videos': 100,
			artists: 50,
			playlists: 50,
		});
		expect(APPLE_MUSIC_DEFAULT_CHUNK_SIZES).toEqual({
			songs: 100,
			albums: 100,
			'music-videos': 100,
			artists: 50,
			playlists: 25,
		});
	});

	it('cuts 120 artist ids into three requests of at most 50', async () => {
		const echo = echoFetch((id) => artist({ id }));
		const result = await testClient(echo.fetch).getArtists(range(120));
		expect(echo.urls.map((url) => idsOf(url).length)).toEqual([50, 50, 20]);
		expect(result).toHaveLength(120);
	});

	it('cuts 60 playlist ids into three requests of at most 25, or two with chunkSize 50', async () => {
		const echo = echoFetch((id) => playlist({ id }));
		await testClient(echo.fetch).getPlaylists(range(60).map((id) => `pl.${id}`));
		expect(echo.urls.map((url) => idsOf(url).length)).toEqual([25, 25, 10]);

		const wide = echoFetch((id) => playlist({ id }));
		await testClient(wide.fetch).getPlaylists(
			range(60).map((id) => `pl.${id}`),
			{ chunkSize: 50 },
		);
		expect(wide.urls.map((url) => idsOf(url).length)).toEqual([50, 10]);
	});

	it('cuts 250 song ids into three requests of at most 100, or one with chunkSize 300', async () => {
		const echo = echoFetch((id) => song({ id }));
		await testClient(echo.fetch).getSongs(range(250));
		expect(echo.urls.map((url) => idsOf(url).length)).toEqual([100, 100, 50]);

		const single = echoFetch((id) => song({ id }));
		await testClient(single.fetch).getSongs(range(250), { chunkSize: 300 });
		expect(single.urls.map((url) => idsOf(url).length)).toEqual([250]);
	});

	it('rejects an id with a comma and ids that are not an array before any fetch', async () => {
		const echo = echoFetch((id) => song({ id }));
		const client = testClient(echo.fetch);
		await expect(client.getSongs(['1,2'])).rejects.toThrow(
			'apple-music: an id cannot contain a comma: "1,2".',
		);
		await expect(client.getSongs(['1', ' 2,3 '])).rejects.toBeInstanceOf(TypeError);
		await expect(client.getSongs('1,2' as never)).rejects.toThrow('apple-music: `ids` must be an array.');
		expect(echo.urls).toHaveLength(0);
	});

	it('rejects a chunkSize above the cap of the resource before any fetch', async () => {
		const echo = echoFetch((id) => artist({ id }));
		const client = testClient(echo.fetch);
		await expect(client.getArtists(['1'], { chunkSize: 51 })).rejects.toBeInstanceOf(RangeError);
		await expect(client.getSongs(['1'], { chunkSize: 301 })).rejects.toBeInstanceOf(RangeError);
		await expect(client.getAlbums(['1'], { chunkSize: 0 })).rejects.toBeInstanceOf(RangeError);
		await expect(client.getPlaylists(['pl.a'], { chunkSize: 1.5 })).rejects.toBeInstanceOf(RangeError);
		expect(echo.urls).toHaveLength(0);
	});

	it('asks for a duplicate once, answers in caller order and omits what Apple did not return', async () => {
		const echo = echoFetch((id) => artist({ id, name: `Artist ${id}` }), ['20']);
		const result = await testClient(echo.fetch).getArtists(['30', 10, '20', '30', '4']);
		expect(echo.urls).toHaveLength(1);
		expect(idsOf(echo.urls[0] as string)).toEqual(['10', '20', '30', '4']);
		expect(result.map((entry) => entry.id)).toEqual(['30', '10', '4']);
		expect(result.every((entry) => entry.type === 'artists')).toBe(true);
	});

	it('answers an empty list without a request', async () => {
		const echo = echoFetch((id) => artist({ id }));
		await expect(testClient(echo.fetch).getArtists([])).resolves.toEqual([]);
		expect(echo.urls).toHaveLength(0);
	});

	it('serves [3,1,2] and [2,3,1] from one cache entry, each in its own order', async () => {
		const echo = echoFetch((id) => song({ id }));
		const client = testClient(echo.fetch);
		expect((await client.getSongs([3, 1, 2])).map((entry) => entry.id)).toEqual(['3', '1', '2']);
		expect((await client.getSongs([2, 3, 1])).map((entry) => entry.id)).toEqual(['2', '3', '1']);
		expect(echo.urls).toHaveLength(1);
	});

	it('rejects the whole batch when one chunk fails, and keeps the good chunk cached', async () => {
		vi.useFakeTimers();
		const ids = range(60, 100);
		const sorted = [...ids].sort();
		const bad = sorted[55] as string;
		let failing = true;
		const urls: string[] = [];
		const fetch: FetchLike = async (url) => {
			urls.push(url);
			const asked = idsOf(url);
			if (failing && asked.includes(bad)) return apiResponse({ status: 500 });
			return fakeResponse({ body: page(asked.map((id) => artist({ id }))) });
		};
		const client = testClient(fetch);
		const failed = expect(client.getArtists(ids)).rejects.toMatchObject({ status: 500 });
		await vi.advanceTimersByTimeAsync(60_000);
		await failed;
		// One good chunk, and the bad one three times.
		expect(urls).toHaveLength(4);

		failing = false;
		await expect(client.getArtists(ids)).resolves.toHaveLength(60);
		expect(urls).toHaveLength(5);
		expect(idsOf(urls[4] as string)).toContain(bad);
	});

	it('remembers an id-list answer without entries for ttl.notFoundMs only', async () => {
		vi.useFakeTimers();
		const missing = ['9'];
		const echo = echoFetch((id) => song({ id }), missing);
		const client = testClient(echo.fetch);
		const ids = async (...asked: string[]) => (await client.getSongs(asked)).map((entry) => entry.id);
		await expect(ids('1', '9')).resolves.toEqual(['1']);
		await expect(ids('1', '9')).resolves.toEqual(['1']);
		await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
		await expect(ids('1', '9')).resolves.toEqual(['1']);
		expect(echo.urls.map(idsOf)).toEqual([['1', '9'], ['9']]);
		missing.length = 0;
		await vi.advanceTimersByTimeAsync(1);
		// Together: the second finds the first one's request under way, not the expired miss.
		await expect(Promise.all([ids('9'), ids('1', '9')])).resolves.toEqual([['9'], ['1', '9']]);
		expect(echo.urls).toHaveLength(3);
	});

	it('throws when the whole ids request answers 404', async () => {
		const fake = fakeFetch([{ status: 404 }]);
		await expect(testClient(fake.fetch).getArtists(['1'])).rejects.toMatchObject({ status: 404 });
	});
});

describe('apple-music id batching: entries that were not asked for', () => {
	it('leaves out an entry under an unrequested id and says so at debug', async () => {
		const logger = recordingLogger();
		const fake = fakeFetch([{ body: page([artist({ id: '4' }), artist({ id: '777' })]) }]);
		const result = await testClient(fake.fetch, { logger }).getArtists(['30', '4']);
		expect(result.map((entry) => entry.id)).toEqual(['4']);
		expect(logger.debug).toHaveBeenCalledWith('apple-music: entries under ids that were not requested', {
			resource: 'artists',
			count: 1,
		});
	});
});
