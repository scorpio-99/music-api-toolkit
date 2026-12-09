import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	albumIdFromSongUrl,
	editorialText,
	flattenSong,
	isMusicVideoTrack,
	parseReleaseDate,
	previewOf,
} from '../../src/apple-music/index';
import type { AppleMusicSongResource } from '../../src/apple-music/index';
import { ARTWORK, musicVideo, song } from './fixtures';

afterEach(() => {
	vi.unstubAllEnvs();
});

describe('flattenSong', () => {
	it('flattens a song with relationships: performers in order, album from the relationship', () => {
		const full: AppleMusicSongResource = {
			...song({ id: '1', artistName: 'Test Artist B & Test Artist A', contentRating: 'explicit' }),
			relationships: {
				artists: {
					data: [
						{ id: '602', attributes: { name: 'Test Artist B', artwork: ARTWORK } },
						{ id: '601', attributes: { name: 'Test Artist A' } },
						{ id: '603' },
					],
				},
				albums: { data: [{ id: '5999' }] },
			},
		};
		expect(flattenSong(full)).toEqual({
			id: '1',
			name: 'Test Song A',
			artistName: 'Test Artist B & Test Artist A',
			artists: [
				{ id: '602', name: 'Test Artist B', artwork: ARTWORK },
				{ id: '601', name: 'Test Artist A' },
				{ id: '603' },
			],
			albumId: '5999',
			albumName: 'Test Album',
			durationMs: 180_000,
			previewUrl: 'https://audio.example.test/1.m4a',
			artwork: ARTWORK,
			releaseDate: '2026-03-14',
			isExplicit: true,
			url: 'https://music.example.test/us/album/test-album/5001?i=1',
		});
	});

	it('falls back to the URL for the album id and leaves a missing duration undefined', () => {
		const bare = flattenSong(
			song({ id: '2', durationInMillis: undefined, previews: [], artistName: undefined }),
		);
		expect(bare.albumId).toBe('5001');
		expect(bare.artists).toEqual([]);
		expect(bare.artistName).toBe('');
		expect(bare.isExplicit).toBe(false);
		expect('durationMs' in bare).toBe(false);
		expect('previewUrl' in bare).toBe(false);
		expect(flattenSong(song({ durationInMillis: Number.NaN })).durationMs).toBeUndefined();
		expect(flattenSong(song({ url: undefined })).albumId).toBeUndefined();
	});
});

describe('albumIdFromSongUrl', () => {
	it('reads the album id from a song URL and from an album URL', () => {
		expect(albumIdFromSongUrl('https://music.example.test/us/album/test-album/5001?i=1001')).toBe('5001');
		expect(albumIdFromSongUrl('https://music.example.test/de/album/test-album/5001')).toBe('5001');
		expect(albumIdFromSongUrl('https://music.example.test/us/album/5001?i=1001')).toBe('5001');
	});

	it('answers undefined for anything else', () => {
		expect(albumIdFromSongUrl('https://music.example.test/us/artist/test-artist/9001')).toBeUndefined();
		expect(albumIdFromSongUrl('https://music.example.test/us/album/test-album')).toBeUndefined();
		expect(albumIdFromSongUrl('not a url')).toBeUndefined();
		expect(albumIdFromSongUrl('')).toBeUndefined();
		expect(albumIdFromSongUrl(undefined)).toBeUndefined();
	});
});

describe('previewOf / isMusicVideoTrack', () => {
	it('picks the first usable preview', () => {
		expect(previewOf(song())?.url).toBe('https://audio.example.test/1001.m4a');
		expect(previewOf(musicVideo())?.hlsUrl).toBe('https://video.example.test/7001.m3u8');
		expect(previewOf(song({ previews: [] }))).toBeUndefined();
		expect(previewOf(song({ previews: undefined }))).toBeUndefined();
		expect(
			previewOf(song({ previews: [{ url: '' }, { url: 'https://audio.example.test/second.m4a' }] }))
				?.url,
		).toBe('https://audio.example.test/second.m4a');
		expect(previewOf(null)).toBeUndefined();
	});

	it('tells a music video from a song in a mixed track list', () => {
		expect([song(), musicVideo()].map(isMusicVideoTrack)).toEqual([false, true]);
	});
});

describe('parseReleaseDate', () => {
	it('reads the three precisions Apple uses', () => {
		expect(parseReleaseDate('2026')).toEqual({ year: 2026 });
		expect(parseReleaseDate('2026-03')).toEqual({ year: 2026, month: 3 });
		expect(parseReleaseDate('2026-03-14')).toEqual({ year: 2026, month: 3, day: 14 });
		expect(parseReleaseDate('2024-02-29')).toEqual({ year: 2024, month: 2, day: 29 });
	});

	it('answers null for anything else', () => {
		for (const value of [
			'',
			'soon',
			'26-03-14',
			'2026-13',
			'2026-00-10',
			'2026-02-30',
			'2026-03-14T08:00:00Z',
			'14.03.2026',
			undefined,
			null,
		]) {
			expect(parseReleaseDate(value)).toBeNull();
		}
	});

	it('keeps 1 January in its year west of UTC, where new Date(string) does not', () => {
		vi.stubEnv('TZ', 'America/Los_Angeles');
		// The trap this helper exists for.
		expect(new Date('2026-01-01').getFullYear()).toBe(2025);
		const parts = parseReleaseDate('2026-01-01');
		expect(parts).toEqual({ year: 2026, month: 1, day: 1 });
		expect(new Date(parts!.year, parts!.month! - 1, parts!.day).getFullYear()).toBe(2026);
	});

	it('gives the same parts east of UTC', () => {
		vi.stubEnv('TZ', 'Pacific/Auckland');
		expect(parseReleaseDate('2026-12-31')).toEqual({ year: 2026, month: 12, day: 31 });
	});
});

describe('editorialText', () => {
	it('strips tags, turns <br> and </p> into line breaks and decodes entities', () => {
		expect(
			editorialText(
				'<p>First <b>bold</b> &amp; <i>italic</i>.</p><p>Second&nbsp;line<br/>third &#8211; done &lt;b&gt;</p>',
			),
		).toBe('First bold & italic.\n\nSecond line\nthird – done <b>');
		expect(editorialText('Plain   text\twith  spaces')).toBe('Plain text with spaces');
		expect(editorialText('one<BR>two<br >three')).toBe('one\ntwo\nthree');
	});

	it('answers null when nothing is left', () => {
		expect(editorialText('')).toBeNull();
		expect(editorialText('<p> </p><br>')).toBeNull();
		expect(editorialText(undefined)).toBeNull();
	});
});
