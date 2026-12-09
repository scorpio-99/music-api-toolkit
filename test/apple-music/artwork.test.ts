import { describe, expect, it } from 'vitest';
import { artworkUrl } from '../../src/apple-music/index';
import { ARTWORK } from './fixtures';

describe('artworkUrl', () => {
	it('fills a square and a rectangle', () => {
		expect(artworkUrl(ARTWORK, 300)).toBe('https://img.example.test/a/300x300bb.jpg');
		expect(artworkUrl(ARTWORK, { width: 640, height: 360 })).toBe(
			'https://img.example.test/a/640x360bb.jpg',
		);
		expect(artworkUrl(ARTWORK, { width: 640 })).toBe('https://img.example.test/a/640x640bb.jpg');
	});

	it('replaces every occurrence', () => {
		expect(artworkUrl('https://img.example.test/{w}/{h}/{w}x{h}.{f}?f={f}', 50)).toBe(
			'https://img.example.test/50/50/50x50.jpg?f=jpg',
		);
	});

	it('fills {f} with jpg by default and with the format asked for', () => {
		const template = 'https://img.example.test/a/{w}x{h}bb.{f}';
		expect(artworkUrl(template, 100)).toBe('https://img.example.test/a/100x100bb.jpg');
		expect(artworkUrl(template, { width: 100, format: 'webp' })).toBe(
			'https://img.example.test/a/100x100bb.webp',
		);
	});

	it('fills {c} with bb by default and with the crop asked for, every occurrence', () => {
		const template = 'https://img.example.test/a/{w}x{h}{c}.{f}';
		expect(artworkUrl(template, 300)).toBe('https://img.example.test/a/300x300bb.jpg');
		expect(artworkUrl(template, { width: 300, height: 150, crop: 'sr', format: 'png' })).toBe(
			'https://img.example.test/a/300x150sr.png',
		);
		expect(artworkUrl('https://img.example.test/{c}/{w}x{h}{c}.jpg', 10)).toBe(
			'https://img.example.test/bb/10x10bb.jpg',
		);
		expect(() => artworkUrl(template, { width: 300, crop: '../x' })).toThrow(TypeError);
		expect(() => artworkUrl(template, { width: 300, crop: '' })).toThrow(TypeError);
	});

	it('accepts an artwork object or a template string, and chains over a missing one', () => {
		expect(artworkUrl(ARTWORK.url, 10)).toBe(artworkUrl(ARTWORK, 10));
		expect(artworkUrl(undefined, 300)).toBeUndefined();
		expect(artworkUrl(null, 300)).toBeUndefined();
		expect(artworkUrl('', 300)).toBeUndefined();
	});

	it('rounds a fractional size up and does not clamp to the native size', () => {
		expect(artworkUrl(ARTWORK, 299.2)).toBe('https://img.example.test/a/300x300bb.jpg');
		expect(artworkUrl(ARTWORK, 6000)).toBe('https://img.example.test/a/6000x6000bb.jpg');
	});

	it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])('throws RangeError for the size %s', (size) => {
		expect(() => artworkUrl(ARTWORK, size)).toThrow(RangeError);
		expect(() => artworkUrl(ARTWORK, { width: 100, height: size })).toThrow(RangeError);
	});

	it('returns a template without placeholders unchanged', () => {
		expect(artworkUrl('https://img.example.test/fixed.png', 300)).toBe(
			'https://img.example.test/fixed.png',
		);
	});
});
