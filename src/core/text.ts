/** The name-matching fold: NFD, combining marks U+0300–U+036F removed, lower case, outer
 *  whitespace trimmed — "Beyoncé" and "beyonce " compare equal. Inner whitespace and
 *  punctuation stay; callers layer their own rules on top. Not locale-aware on purpose: the
 *  result is the same on every device. */
export function foldName(value: string): string {
	return value
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.trim();
}

/** The character a numeric reference names, or the reference as written for a code point
 *  that is no character: above U+10FFFF (`String.fromCodePoint` throws), U+0000 (a NUL ends
 *  the string for C-based consumers) and a surrogate half U+D800–U+DFFF (a lone one makes
 *  the string invalid UTF-16, which `encodeURIComponent` refuses). */
function codePointOr(original: string, codePoint: number): string {
	if (codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
		return original;
	}
	return String.fromCodePoint(codePoint);
}

/** Decodes numeric references (decimal and hex, astral code points included) and the named
 *  entities `&nbsp; &amp; &lt; &gt; &quot; &apos;`. `&nbsp;` becomes a plain space. A
 *  reference to U+0000, to a surrogate half or beyond U+10FFFF stays as written.
 *
 *  Numeric references and `&nbsp;` decode once (`&amp;#038;` comes out as `&#038;`), while
 *  `&lt; &gt; &quot; &apos;` behind a double-encoded `&amp;` cascade to the character
 *  (`&amp;quot;` comes out as `"`), which is what a sloppy source meant. The order of the
 *  replacements below is what produces both. */
export function decodeHtmlEntities(text: string): string {
	if (!text.includes('&')) return text;
	return text
		.replace(/&#(\d+);/g, (match, digits: string) => codePointOr(match, Number(digits)))
		.replace(/&#x([0-9a-f]+);/gi, (match, hex: string) => codePointOr(match, parseInt(hex, 16)))
		.replace(/&nbsp;/g, ' ')
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'");
}
