import { describe, expect, it } from 'vitest';
import { decodeHtmlEntities, foldName } from '../../src/core/internal';

describe('text', () => {
	it('foldName strips diacritics, case and outer whitespace', () => {
		expect(foldName('Noélie')).toBe('noelie');
		expect(foldName('noelie ')).toBe(foldName('Noélie'));
		expect(foldName('  KALDI RÓS\n')).toBe('kaldi ros');
		expect(foldName('Strömvale')).toBe('stromvale');
		// Precomposed and decomposed spellings of one name fold to the same string. Escaped, so
		// that an editor normalising the file cannot make the two literals one.
		expect(foldName('S\u00f6lva')).toBe(foldName('So\u0308lva'));
		expect(foldName('So\u0308lva')).toBe('solva');
	});

	it('foldName keeps inner whitespace and punctuation', () => {
		expect(foldName('EX/IT')).toBe('ex/it');
		expect(foldName("Larks N' Lanterns")).toBe("larks n' lanterns");
		expect(foldName('The  Meridian')).toBe('the  meridian');
		expect(foldName('V!ola')).toBe('v!ola');
		expect(foldName('The Meridian')).not.toBe(foldName('TheMeridian'));
	});

	it('foldName leaves non-Latin scripts intact', () => {
		expect(foldName('夜の街')).toBe('夜の街');
		expect(foldName('夜の街')).not.toBe(foldName('ひかりの歌'));
		expect(foldName('Пример')).toBe('пример');
		expect(foldName('')).toBe('');
	});

	it('decodes decimal and hex references, astral included', () => {
		expect(decodeHtmlEntities('No&#233;lie')).toBe('Noélie');
		expect(decodeHtmlEntities('No&#xE9;lie &#xe9;')).toBe('Noélie é');
		expect(decodeHtmlEntities('Rock &#038; Roll')).toBe('Rock & Roll');
		expect(decodeHtmlEntities('&#127925; &#x1F3B5;')).toBe('🎵 🎵');
		expect(decodeHtmlEntities('&#8217;')).toBe('’');
	});

	it('decodes the named entities', () => {
		expect(decodeHtmlEntities('a&nbsp;b &amp; c &lt;d&gt; &quot;e&quot; &apos;f&apos;')).toBe(
			'a b & c <d> "e" \'f\'',
		);
		// Entities outside the short list stay as written.
		expect(decodeHtmlEntities('&copy; &eacute;')).toBe('&copy; &eacute;');
	});

	it('numeric references decode once; named ones cascade behind &amp;', () => {
		expect(decodeHtmlEntities('&amp;#038;')).toBe('&#038;');
		expect(decodeHtmlEntities('&amp;#x26;')).toBe('&#x26;');
		expect(decodeHtmlEntities('&amp;nbsp;')).toBe('&nbsp;');
		expect(decodeHtmlEntities('&amp;quot;live&amp;quot;')).toBe('"live"');
		expect(decodeHtmlEntities('&amp;lt;i&amp;gt; &amp;apos;')).toBe("<i> '");
		expect(decodeHtmlEntities('&amp;amp;')).toBe('&amp;');
	});

	it('a reference to U+0000 or to a surrogate half stays as written', () => {
		expect(decodeHtmlEntities('a&#0;b &#x0;')).toBe('a&#0;b &#x0;');
		expect(decodeHtmlEntities('&#xD800;&#55296;&#xDFFF; ok')).toBe('&#xD800;&#55296;&#xDFFF; ok');
		// The neighbours still decode.
		expect(decodeHtmlEntities('&#1;&#xD7FF;&#xE000;')).toBe('\u0001\uD7FF\uE000');
		expect(() => encodeURIComponent(decodeHtmlEntities('&#xD800;'))).not.toThrow();
	});

	it('foldName removes exactly the combining marks U+0300 to U+036F', () => {
		expect(foldName('a\u0300b\u036fc')).toBe('abc');
		// Just outside the range on both sides (neither decomposes nor has a lower case): kept.
		expect(foldName('a\u02ffb\u0375c')).toBe('a\u02ffb\u0375c');
	});

	it('an out-of-range reference stays as written', () => {
		expect(decodeHtmlEntities('&#1114112;')).toBe('&#1114112;');
		expect(decodeHtmlEntities('&#x110000;')).toBe('&#x110000;');
		expect(decodeHtmlEntities('&#99999999999; ok &#65;')).toBe('&#99999999999; ok A');
		expect(decodeHtmlEntities('&#1114111;')).toBe('\u{10FFFF}');
	});

	it('text without entities is returned unchanged', () => {
		expect(decodeHtmlEntities('Plain text, no entity.')).toBe('Plain text, no entity.');
		expect(decodeHtmlEntities('Salt & Pepper &; &#; &#x;')).toBe('Salt & Pepper &; &#; &#x;');
		expect(decodeHtmlEntities('')).toBe('');
	});
});
