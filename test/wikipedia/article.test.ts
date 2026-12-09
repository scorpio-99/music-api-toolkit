import { describe, expect, it } from 'vitest';
import { assertLang, normalizeTitle, pageviewTitleSegment } from '../../src/wikipedia/article';
import { articleUrl } from '../../src/wikipedia/index';

describe('articleUrl', () => {
	it('turns spaces into underscores', () => {
		expect(articleUrl('en', 'The Example Band')).toBe('https://en.wikipedia.org/wiki/The_Example_Band');
	});

	it('keeps slashes and colons readable', () => {
		expect(articleUrl('en', 'AC/DC')).toBe('https://en.wikipedia.org/wiki/AC/DC');
		expect(articleUrl('de', 'Beispiel: Die Band')).toBe(
			'https://de.wikipedia.org/wiki/Beispiel:_Die_Band',
		);
	});

	it('percent-encodes everything else', () => {
		expect(articleUrl('de', 'Die Ärzte')).toBe('https://de.wikipedia.org/wiki/Die_%C3%84rzte');
		expect(articleUrl('en', 'Who? (band)')).toBe('https://en.wikipedia.org/wiki/Who%3F_(band)');
		expect(articleUrl('en', "Guns N' Roses")).toBe("https://en.wikipedia.org/wiki/Guns_N'_Roses");
		expect(articleUrl('ja', 'サンプル')).toBe(
			'https://ja.wikipedia.org/wiki/%E3%82%B5%E3%83%B3%E3%83%97%E3%83%AB',
		);
	});

	it('treats underscores and spaces alike', () => {
		expect(articleUrl('en', 'The_Example_Band')).toBe(articleUrl('en', ' The Example Band '));
	});

	it('throws TypeError for an invalid language or an empty title', () => {
		expect(() => articleUrl('en.evil', 'Example')).toThrow(TypeError);
		expect(() => articleUrl('en', '   ')).toThrow(TypeError);
	});
});

describe('pageview title segment', () => {
	it('escapes the slash the article URL keeps', () => {
		expect(pageviewTitleSegment('AC/DC')).toBe('AC%2FDC');
		expect(articleUrl('en', 'AC/DC').endsWith('/AC/DC')).toBe(true);
	});

	it('sends the underscore form', () => {
		expect(pageviewTitleSegment('The Example Band')).toBe('The_Example_Band');
		expect(pageviewTitleSegment('Die Ärzte')).toBe('Die_%C3%84rzte');
	});
});

describe('language validation', () => {
	it.each(['en', 'zh-min-nan', 'simple', 'be-tarask'])('accepts %s', (lang) => {
		expect(assertLang(lang)).toBe(lang);
	});

	it.each(['EN', 'en.evil', 'en/', 'be_x_old', '', '-en', 'en-', 'a'.repeat(21), 'en wiki'])(
		'rejects %j',
		(lang) => {
			expect(() => assertLang(lang)).toThrow(TypeError);
		},
	);

	it('rejects a value that is not a string', () => {
		expect(() => assertLang(undefined as unknown as string)).toThrow(TypeError);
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
		expect(normalizeTitle('AC/DC: Live (album)?')).toBe('AC/DC: Live (album)?');
	});
});
