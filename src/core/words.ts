// Whole-word search in folded names, for every script. Written with code-unit ranges because
// `\p{L}` is not available on every runtime the library targets.

/** [from, to] code-unit ranges that separate words: ASCII other than letters and digits,
 *  Latin-1 punctuation, symbols and spaces, ×, ÷, the general punctuation, symbol and arrow
 *  blocks, supplemental punctuation, CJK punctuation, the CJK compatibility forms and the
 *  full-width ASCII punctuation. Everything else (letters and digits of any script, combining
 *  marks) is part of a word. */
const SEPARATORS: readonly (readonly [number, number])[] = [
	[0x0000, 0x002f],
	[0x003a, 0x0040],
	[0x005b, 0x0060],
	[0x007b, 0x00bf],
	[0x00d7, 0x00d7],
	[0x00f7, 0x00f7],
	[0x2000, 0x2bff],
	[0x2e00, 0x2e7f],
	[0x3000, 0x303f],
	[0xfe30, 0xfe4f],
	[0xff00, 0xff0f],
	[0xff1a, 0xff20],
	[0xff3b, 0xff40],
	[0xff5b, 0xff65],
];

/** Scripts written without spaces between words: Thai, Lao, Tibetan, Myanmar, Khmer, kana,
 *  Bopomofo, Han, half-width katakana, and the surrogate halves of the supplementary planes
 *  (where most rare Han characters live). A name in one of them can stand inside a longer run
 *  of letters with no break, so a position next to such a letter counts as a word edge. */
const UNSPACED: readonly (readonly [number, number])[] = [
	[0x0e00, 0x0fff],
	[0x1000, 0x109f],
	[0x1780, 0x17ff],
	[0x3040, 0x312f],
	[0x31f0, 0x31ff],
	[0x3400, 0x4dbf],
	[0x4e00, 0x9fff],
	[0xf900, 0xfaff],
	[0xff66, 0xff9f],
	[0xd800, 0xdfff],
];

function inRanges(code: number, ranges: readonly (readonly [number, number])[]): boolean {
	return ranges.some(([from, to]) => code >= from && code <= to);
}

function isSeparator(code: number): boolean {
	return inRanges(code, SEPARATORS);
}

/** Whether a word may end between the code units at `before` and `before + 1` of `text`
 *  (outside the string is an edge). */
function isWordEdge(text: string, before: number): boolean {
	if (before < 0 || before + 1 >= text.length) return true;
	const left = text.charCodeAt(before);
	const right = text.charCodeAt(before + 1);
	if (isSeparator(left) || isSeparator(right)) return true;
	return inRanges(left, UNSPACED) || inRanges(right, UNSPACED);
}

/**
 * Where `needle` stands in `haystack` as whole words: the index of its first occurrence with
 * a word edge on both sides, or -1. "tide" is found in "tide pool", not in "tidewell" or
 * "riptides"; "пример" not in "примерка". In scripts written without spaces (Han, kana, Thai,
 * …) any position next to a letter of that script is an edge: there the plain substring is
 * the only workable rule. Both strings are expected folded (`foldName`); an empty needle is
 * never found.
 */
export function wordIndexOf(haystack: string, needle: string): number {
	if (needle === '') return -1;
	// Knuth-Morris-Pratt: every occurrence, overlapping ones included, in time linear in both
	// lengths. Re-searching from each occurrence that has no word edge would be quadratic on a
	// long run of one letter with a long needle of the same letter (both are provider text).
	const border = borders(needle);
	let matched = 0;
	for (let index = 0; index < haystack.length; index++) {
		const unit = haystack.charCodeAt(index);
		while (matched > 0 && needle.charCodeAt(matched) !== unit) matched = border[matched - 1] as number;
		if (needle.charCodeAt(matched) === unit) matched++;
		if (matched === needle.length) {
			const at = index - needle.length + 1;
			if (isWordEdge(haystack, at - 1) && isWordEdge(haystack, index)) return at;
			matched = border[matched - 1] as number;
		}
	}
	return -1;
}

/** For each prefix of `text`, the length of its longest proper prefix that is also its
 *  suffix: the KMP failure table. */
function borders(text: string): Int32Array {
	const table = new Int32Array(text.length);
	let length = 0;
	for (let index = 1; index < text.length; index++) {
		const unit = text.charCodeAt(index);
		while (length > 0 && text.charCodeAt(length) !== unit) length = table[length - 1] as number;
		if (text.charCodeAt(length) === unit) length++;
		table[index] = length;
	}
	return table;
}

/** `test` on a caller's pattern: one with the `g` or `y` flag keeps a position between
 *  calls, which would make every second test of the same text fail. */
export function patternMatches(pattern: RegExp, text: string): boolean {
	pattern.lastIndex = 0;
	return pattern.test(text);
}

/** Whether `text` holds a letter or digit of any script. */
export function hasWordCharacter(text: string): boolean {
	for (let index = 0; index < text.length; index++) {
		if (!isSeparator(text.charCodeAt(index))) return true;
	}
	return false;
}
