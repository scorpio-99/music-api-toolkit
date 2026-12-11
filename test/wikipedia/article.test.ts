import { describe, expect, it } from 'vitest';
import { editionOf, normalizeTitle, pageviewTitleSegment } from '../../src/wikipedia/article';
import { wikipediaArticleUrl } from '../../src/wikipedia/index';

describe('wikipediaArticleUrl', () => {
	it('turns spaces into underscores', () => {
		expect(wikipediaArticleUrl('en', 'The Example Band')).toBe(
			'https://en.wikipedia.org/wiki/The_Example_Band',
		);
	});

	it('keeps slashes and colons readable', () => {
		expect(wikipediaArticleUrl('en', 'Sample/Band')).toBe('https://en.wikipedia.org/wiki/Sample/Band');
		expect(wikipediaArticleUrl('de', 'Beispiel: Die Band')).toBe(
			'https://de.wikipedia.org/wiki/Beispiel:_Die_Band',
		);
	});

	it('percent-encodes everything else', () => {
		expect(wikipediaArticleUrl('de', 'Ältere Beispielband')).toBe(
			'https://de.wikipedia.org/wiki/%C3%84ltere_Beispielband',
		);
		expect(wikipediaArticleUrl('en', 'Who? (band)')).toBe('https://en.wikipedia.org/wiki/Who%3F_(band)');
		expect(wikipediaArticleUrl('en', "Rock N' Example")).toBe(
			"https://en.wikipedia.org/wiki/Rock_N'_Example",
		);
		expect(wikipediaArticleUrl('ja', 'サンプル')).toBe(
			'https://ja.wikipedia.org/wiki/%E3%82%B5%E3%83%B3%E3%83%97%E3%83%AB',
		);
	});

	it('treats underscores and spaces alike', () => {
		expect(wikipediaArticleUrl('en', 'The_Example_Band')).toBe(
			wikipediaArticleUrl('en', ' The Example Band '),
		);
	});

	it('throws TypeError for an invalid language or an empty title', () => {
		expect(() => wikipediaArticleUrl('en.evil', 'Example')).toThrow(TypeError);
		expect(() => wikipediaArticleUrl('en', '   ')).toThrow(TypeError);
	});
});

describe('pageview title segment', () => {
	it('escapes the slash the article URL keeps', () => {
		expect(pageviewTitleSegment('Sample/Band')).toBe('Sample%2FBand');
		expect(wikipediaArticleUrl('en', 'Sample/Band').endsWith('/Sample/Band')).toBe(true);
	});

	it('sends the underscore form', () => {
		expect(pageviewTitleSegment('The Example Band')).toBe('The_Example_Band');
		expect(pageviewTitleSegment('Ältere Beispielband')).toBe('%C3%84ltere_Beispielband');
	});
});

describe('language validation', () => {
	it.each(['en', 'zh-min-nan', 'simple', 'be-tarask'])('accepts %s', (lang) => {
		expect(editionOf(lang)).toBe(lang);
	});

	it.each(['EN', 'en.evil', 'en/', 'be_x_old', '', '-en', 'en-', 'a'.repeat(21), 'en wiki'])(
		'rejects %j',
		(lang) => {
			expect(() => editionOf(lang)).toThrow(TypeError);
		},
	);

	it('rejects a value that is not a string', () => {
		expect(() => editionOf(undefined as unknown as string)).toThrow(TypeError);
	});
});

describe('title validation', () => {
	it.each(['a|b', 'a#b', '', '   ', 'a\u0000b', 'a\nb', 'a<b', 'a[b]', 'a{b}', '___'])(
		'rejects %j',
		(title) => {
			expect(() => normalizeTitle(title)).toThrow(TypeError);
		},
	);

	it('trims and uses the space form', () => {
		expect(normalizeTitle('  The_Example Band ')).toBe('The Example Band');
	});

	it('keeps punctuation a title can carry', () => {
		expect(normalizeTitle('Sample/Band: Live (album)?')).toBe('Sample/Band: Live (album)?');
	});
});
