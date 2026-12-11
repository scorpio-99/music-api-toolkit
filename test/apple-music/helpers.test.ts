import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	appleMusicAlbumIdFromSongUrl,
	appleMusicEditorialText,
	flattenAppleMusicSong,
	isAppleMusicMusicVideoTrack,
	parseAppleMusicReleaseDate,
	appleMusicPreviewOf,
} from '../../src/apple-music/index';
import type { AppleMusicSongResource } from '../../src/apple-music/index';
import { ARTWORK, musicVideo, song } from './fixtures';

afterEach(() => {
	vi.unstubAllEnvs();
});

describe('flattenAppleMusicSong', () => {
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
		expect(flattenAppleMusicSong(full)).toEqual({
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
		const bare = flattenAppleMusicSong(
			song({ id: '2', durationInMillis: undefined, previews: [], artistName: undefined }),
		);
		expect(bare.albumId).toBe('5001');
		expect(bare.artists).toEqual([]);
		expect(bare.artistName).toBe('');
		expect(bare.isExplicit).toBe(false);
		expect('durationMs' in bare).toBe(false);
		expect('previewUrl' in bare).toBe(false);
		expect(flattenAppleMusicSong(song({ durationInMillis: Number.NaN })).durationMs).toBeUndefined();
		expect(flattenAppleMusicSong(song({ url: undefined })).albumId).toBeUndefined();
	});
});

describe('appleMusicAlbumIdFromSongUrl', () => {
	it('reads the album id from a song URL and from an album URL', () => {
		expect(
			appleMusicAlbumIdFromSongUrl('https://music.example.test/us/album/test-album/5001?i=1001'),
		).toBe('5001');
		expect(appleMusicAlbumIdFromSongUrl('https://music.example.test/de/album/test-album/5001')).toBe(
			'5001',
		);
		expect(appleMusicAlbumIdFromSongUrl('https://music.example.test/us/album/5001?i=1001')).toBe('5001');
	});

	it('answers undefined for anything else', () => {
		expect(
			appleMusicAlbumIdFromSongUrl('https://music.example.test/us/artist/test-artist/9001'),
		).toBeUndefined();
		expect(
			appleMusicAlbumIdFromSongUrl('https://music.example.test/us/album/test-album'),
		).toBeUndefined();
		expect(appleMusicAlbumIdFromSongUrl('not a url')).toBeUndefined();
		expect(appleMusicAlbumIdFromSongUrl('')).toBeUndefined();
		expect(appleMusicAlbumIdFromSongUrl(undefined)).toBeUndefined();
	});
});

describe('appleMusicPreviewOf / isAppleMusicMusicVideoTrack', () => {
	it('picks the first usable preview', () => {
		expect(appleMusicPreviewOf(song())?.url).toBe('https://audio.example.test/1001.m4a');
		expect(appleMusicPreviewOf(musicVideo())?.hlsUrl).toBe('https://video.example.test/7001.m3u8');
		expect(appleMusicPreviewOf(song({ previews: [] }))).toBeUndefined();
		expect(appleMusicPreviewOf(song({ previews: undefined }))).toBeUndefined();
		expect(
			appleMusicPreviewOf(
				song({ previews: [{ url: '' }, { url: 'https://audio.example.test/second.m4a' }] }),
			)?.url,
		).toBe('https://audio.example.test/second.m4a');
		expect(appleMusicPreviewOf(null)).toBeUndefined();
	});

	it('tells a music video from a song in a mixed track list', () => {
		expect([song(), musicVideo()].map(isAppleMusicMusicVideoTrack)).toEqual([false, true]);
	});
});

describe('parseAppleMusicReleaseDate', () => {
	it('reads the three precisions Apple uses', () => {
		expect(parseAppleMusicReleaseDate('2026')).toEqual({ year: 2026 });
		expect(parseAppleMusicReleaseDate('2026-03')).toEqual({ year: 2026, month: 3 });
		expect(parseAppleMusicReleaseDate('2026-03-14')).toEqual({ year: 2026, month: 3, day: 14 });
		expect(parseAppleMusicReleaseDate('2024-02-29')).toEqual({ year: 2024, month: 2, day: 29 });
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
			expect(parseAppleMusicReleaseDate(value)).toBeNull();
		}
	});

	it('keeps 1 January in its year west of UTC, where new Date(string) does not', () => {
		vi.stubEnv('TZ', 'America/Los_Angeles');
		// The trap this helper exists for.
		expect(new Date('2026-01-01').getFullYear()).toBe(2025);
		const parts = parseAppleMusicReleaseDate('2026-01-01');
		expect(parts).toEqual({ year: 2026, month: 1, day: 1 });
		expect(new Date(parts!.year, parts!.month! - 1, parts!.day).getFullYear()).toBe(2026);
	});

	it('gives the same parts east of UTC, where a local date read back as UTC does not', () => {
		vi.stubEnv('TZ', 'Pacific/Auckland');
		// The trap east of UTC (and the proof that the zone moved): local midnight is the day
		// before in UTC.
		expect(new Date(2026, 11, 31).toISOString().slice(0, 10)).toBe('2026-12-30');
		const parts = parseAppleMusicReleaseDate('2026-12-31');
		expect(parts).toEqual({ year: 2026, month: 12, day: 31 });
		expect(new Date(parts!.year, parts!.month! - 1, parts!.day).getDate()).toBe(31);
	});
});

describe('appleMusicEditorialText', () => {
	it('strips tags, turns <br> and </p> into line breaks and decodes entities', () => {
		expect(
			appleMusicEditorialText(
				'<p>First <b>bold</b> &amp; <i>italic</i>.</p><p>Second&nbsp;line<br/>third &#8211; done &lt;b&gt;</p>',
			),
		).toBe('First bold & italic.\n\nSecond line\nthird – done <b>');
		expect(appleMusicEditorialText('Plain   text\twith  spaces')).toBe('Plain text with spaces');
		expect(appleMusicEditorialText('one<BR>two<br >three')).toBe('one\ntwo\nthree');
	});

	it('keeps a < or > that opens no tag', () => {
		expect(appleMusicEditorialText('1 < 2 and 3 > 2')).toBe('1 < 2 and 3 > 2');
		expect(appleMusicEditorialText('<3 for <b>this</b> & <<that>>')).toBe('<3 for this & <>');
		expect(appleMusicEditorialText('a <i class="x">b</i> c</P>d')).toBe('a b c\n\nd');
	});

	it('answers null when nothing is left', () => {
		expect(appleMusicEditorialText('')).toBeNull();
		expect(appleMusicEditorialText('<p> </p><br>')).toBeNull();
		expect(appleMusicEditorialText(undefined)).toBeNull();
	});
});
