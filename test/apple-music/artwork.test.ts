import { describe, expect, it } from 'vitest';
import { appleMusicArtworkUrl } from '../../src/apple-music/index';
import { ARTWORK } from './fixtures';

describe('appleMusicArtworkUrl', () => {
	it('fills a square and a rectangle', () => {
		expect(appleMusicArtworkUrl(ARTWORK, 300)).toBe('https://img.example.test/a/300x300bb.jpg');
		expect(appleMusicArtworkUrl(ARTWORK, { width: 640, height: 360 })).toBe(
			'https://img.example.test/a/640x360bb.jpg',
		);
		expect(appleMusicArtworkUrl(ARTWORK, { width: 640 })).toBe(
			'https://img.example.test/a/640x640bb.jpg',
		);
	});

	it('replaces every occurrence', () => {
		expect(appleMusicArtworkUrl('https://img.example.test/{w}/{h}/{w}x{h}.{f}?f={f}', 50)).toBe(
			'https://img.example.test/50/50/50x50.jpg?f=jpg',
		);
	});

	it('fills {f} with jpg by default and with the format asked for', () => {
		const template = 'https://img.example.test/a/{w}x{h}bb.{f}';
		expect(appleMusicArtworkUrl(template, 100)).toBe('https://img.example.test/a/100x100bb.jpg');
		expect(appleMusicArtworkUrl(template, { width: 100, format: 'webp' })).toBe(
			'https://img.example.test/a/100x100bb.webp',
		);
	});

	it('fills {c} with bb by default and with the crop asked for, every occurrence', () => {
		const template = 'https://img.example.test/a/{w}x{h}{c}.{f}';
		expect(appleMusicArtworkUrl(template, 300)).toBe('https://img.example.test/a/300x300bb.jpg');
		expect(appleMusicArtworkUrl(template, { width: 300, height: 150, crop: 'sr', format: 'png' })).toBe(
			'https://img.example.test/a/300x150sr.png',
		);
		expect(appleMusicArtworkUrl('https://img.example.test/{c}/{w}x{h}{c}.jpg', 10)).toBe(
			'https://img.example.test/bb/10x10bb.jpg',
		);
		expect(() => appleMusicArtworkUrl(template, { width: 300, crop: '../x' })).toThrow(TypeError);
		expect(() => appleMusicArtworkUrl(template, { width: 300, crop: '' })).toThrow(TypeError);
	});

	it('accepts an artwork object or a template string, and chains over a missing one', () => {
		expect(appleMusicArtworkUrl(ARTWORK.url, 10)).toBe(appleMusicArtworkUrl(ARTWORK, 10));
		expect(appleMusicArtworkUrl(undefined, 300)).toBeUndefined();
		expect(appleMusicArtworkUrl(null, 300)).toBeUndefined();
		expect(appleMusicArtworkUrl('', 300)).toBeUndefined();
	});

	it('rounds a fractional size up and does not clamp to the native size', () => {
		expect(appleMusicArtworkUrl(ARTWORK, 299.2)).toBe('https://img.example.test/a/300x300bb.jpg');
		expect(appleMusicArtworkUrl(ARTWORK, 6000)).toBe('https://img.example.test/a/6000x6000bb.jpg');
	});

	it.each(['$&$&', 'gif', '../../x', ''])('throws TypeError for the format %j', (format) => {
		expect(() => appleMusicArtworkUrl(ARTWORK, { width: 10, format: format as 'jpg' })).toThrow(
			TypeError,
		);
	});

	it.each([0, 0.5, -5, Number.NaN, Number.POSITIVE_INFINITY])(
		'throws RangeError for the size %s',
		(size) => {
			expect(() => appleMusicArtworkUrl(ARTWORK, size)).toThrow(RangeError);
			expect(() => appleMusicArtworkUrl(ARTWORK, { width: 100, height: size })).toThrow(RangeError);
		},
	);

	it('returns a template without placeholders unchanged', () => {
		expect(appleMusicArtworkUrl('https://img.example.test/fixed.png', 300)).toBe(
			'https://img.example.test/fixed.png',
		);
	});
});
