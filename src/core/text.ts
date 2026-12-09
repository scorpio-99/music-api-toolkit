/** The name-matching fold: NFD, combining marks U+0300–U+036F removed, lower case, outer
 *  whitespace trimmed — "Beyoncé" and "beyonce " compare equal. Inner whitespace and
 *  punctuation stay; callers layer their own rules on top. Not locale-aware on purpose: the
 *  result is the same on every device. */
export function foldName(value: string): string {
	return value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

/** A code point above U+10FFFF would make `String.fromCodePoint` throw; the reference stays
 *  as written instead. */
function codePointOr(original: string, codePoint: number): string {
	return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : original;
}

/** Decodes numeric references (decimal and hex, astral code points included) and the named
 *  entities `&nbsp; &amp; &lt; &gt; &quot; &apos;`. `&nbsp;` becomes a plain space.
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
