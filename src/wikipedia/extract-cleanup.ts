import { decodeHtmlEntities } from '../core/internal';
import { assertCallOptions } from './arguments';
import { RULE_FIELDS } from './cleanup-presets';
import type { WikipediaArticle, WikipediaBiographyCleanupRules, WikipediaBiographyOptions } from './types';

// Engine constraints for everything in this file: the code runs on Hermes and on older
// Safari, so no regex lookbehind and no `\p{…}` class. Whole-word matching is done with
// string operations and an explicit letter test; caller-supplied words therefore never enter
// a pattern and need no escaping.
//
// Cost: the public function takes any text (an extract fetched elsewhere, a proxy's error
// page), so every step is linear in its length. No pattern may scan on from a position to a
// closer that never comes (tag patterns search only up to the last `>`, comments are found
// with `indexOf`), nothing is rebuilt from the whole text per removal, and nested
// parentheticals are judged to a fixed depth.
//
// What may be deleted: markup, pronunciation aids, the empty shells and separators their
// removal leaves, and what a caller's rules name. Article text is never rewritten elsewhere:
// spaces are closed up only where something was removed (see `CUT`).

export const DEFAULT_SENTENCE_TERMINATORS: readonly string[] = [
	'.',
	'!',
	'?',
	'。',
	'！',
	'？',
	'।',
	'۔',
	'؟',
];
/** A cut back to the last sentence end must leave at least this much text. */
export const DEFAULT_MIN_LENGTH_AFTER_SENTENCE_TRIM = 122;

/**
 * Marks the place of every removal until the text is healed. A noncharacter: Unicode reserves
 * U+FDD0 for internal use, so it is never article text (one in the input is dropped first).
 * Healing runs at these marks only: run over the whole text it would rewrite real typography
 * (".45 Lanterns", "…And Then the Tide", French "Paris : la ville").
 */
const CUT = '\ufdd0';

function withoutCuts(text: string): string {
	return text.split(CUT).join('');
}

/**
 * Phonetic notation: IPA Extensions (U+0250–U+02AF) and the stress and length marks ˈ ˌ ː ˑ.
 * The rest of the Spacing Modifier Letters stays out: it holds the ʻokina of Hawaiian, the
 * ʿ ʾ of Arabic and Hebrew transliteration and the primes of Cyrillic transliteration, which
 * ordinary names are written with. A transcription made of letters outside these (/θæŋk/) is
 * kept: missing notation costs less than deleted text.
 */
const IPA_CHARACTER = /[\u0250-\u02af\u02c8\u02cc\u02d0\u02d1]/;
/** Scripts that write words with letters that have no case. Scripts written without spaces
 *  (Han, kana, Thai) are left out on purpose: a rule word is meant to match inside a run of
 *  them. */
function isCaselessLetter(character: string): boolean {
	const code = character.charCodeAt(0);
	// Combining marks, Hebrew to N'Ko, the Indic blocks, Hangul (jamo, compatibility jamo,
	// syllables): Korean is written with spaces between words.
	return (
		(code >= 0x0300 && code <= 0x036f) ||
		(code >= 0x0590 && code <= 0x07ff) ||
		(code >= 0x0900 && code <= 0x0dff) ||
		(code >= 0x1100 && code <= 0x11ff) ||
		(code >= 0x3130 && code <= 0x318f) ||
		(code >= 0xac00 && code <= 0xd7af)
	);
}

/** Whether `character` is part of a word. ASCII `\b` is not usable for this: it sees a
 *  boundary next to every non-ASCII letter ("bürgerlich") and none after a trailing dot. */
function isWordCharacter(character: string | undefined): boolean {
	if (character === undefined || character === '') return false;
	if (character >= '0' && character <= '9') return true;
	return character.toLowerCase() !== character.toUpperCase() || isCaselessLetter(character);
}

/** Whether `word` stands at `index` of `text` as a whole word. A side of the word that is not
 *  itself a letter or digit ("geb." ends in a dot, "*") needs no boundary on that side. */
function isWholeWordAt(text: string, word: string, index: number): boolean {
	if (isWordCharacter(word[0]) && isWordCharacter(text[index - 1])) return false;
	const end = index + word.length;
	return !(isWordCharacter(word[word.length - 1]) && isWordCharacter(text[end]));
}

/** Both arguments lower-cased by the caller. */
function containsWord(text: string, word: string): boolean {
	let index = text.indexOf(word);
	while (index !== -1) {
		if (isWholeWordAt(text, word, index)) return true;
		index = text.indexOf(word, index + 1);
	}
	return false;
}

function endsWithWord(text: string, word: string): boolean {
	const index = text.length - word.length;
	return index >= 0 && text.endsWith(word) && isWholeWordAt(text, word, index);
}

function startsWithWord(text: string, word: string): boolean {
	return text.startsWith(word) && isWholeWordAt(text, word, 0);
}

/** The rule words of one list, trimmed and in NFC (a text in NFD would otherwise never match
 *  an NFC rule word). A list that is not an array is a caller's mistake: a string would be
 *  read letter by letter, and every one-letter "word" would match. */
function ruleWords(name: string, words: readonly string[] | undefined, lowerCase: boolean): string[] {
	if (words === undefined || words === null) return [];
	if (!Array.isArray(words)) {
		throw new TypeError(`wikipedia: \`rules.${name}\` must be an array of strings.`);
	}
	const result: string[] = [];
	for (const word of words as readonly unknown[]) {
		if (typeof word !== 'string') continue;
		const trimmed = word.trim().normalize('NFC');
		const value = lowerCase ? trimmed.toLowerCase() : trimmed;
		if (value !== '') result.push(value);
	}
	return result;
}

/** A list option of the clean-up: the default when left out, else an array of non-empty
 *  strings. */
function stringList(
	name: string,
	given: readonly string[] | undefined,
	fallback: readonly string[],
): string[] {
	const list = given ?? fallback;
	if (!Array.isArray(list)) throw new TypeError(`wikipedia: \`${name}\` must be an array of strings.`);
	return (list as readonly unknown[]).filter(
		(entry): entry is string => typeof entry === 'string' && entry !== '',
	);
}

// --- Markup ------------------------------------------------------------------------------

const OPENING_TAG = /<([a-z][a-z0-9]*)(\s[^>]*)?>/gi;
const HEADING_NAME = /^h[1-6]$/;
/** One attribute of a tag: a name, optionally `=` and a quoted or bare value. No white space in
 *  front: from every position of a run that no name follows it would be scanned to its end. */
const ATTRIBUTE = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/y;

/**
 * The value of one attribute, read by walking the attributes in order: a search for
 * `class=` anywhere would also find it inside another attribute's quoted value
 * (`title="has class=IPA inside"`). The first occurrence counts, as in HTML.
 */
function attributeValue(attributes: string, name: 'class' | 'title'): string | undefined {
	const pattern = new RegExp(ATTRIBUTE.source, 'y');
	let index = 0;
	while (index < attributes.length) {
		pattern.lastIndex = index;
		const match = pattern.exec(attributes);
		if (match === null || pattern.lastIndex === index) {
			// Not an attribute here (a stray quote or `/`): step over one character.
			index++;
			continue;
		}
		index = pattern.lastIndex;
		if ((match[1] ?? '').toLowerCase() === name) return match[2] ?? match[3] ?? match[4] ?? '';
	}
	return undefined;
}

/**
 * The index just behind the close tag that matches an element opened before `from`.
 * Counts depth: a non-greedy "up to the next close tag" stops at the close of a NESTED element
 * of the same name and leaves the tail of the outer one in the text. `-1` for an element that
 * is never closed.
 */
function elementEnd(html: string, name: string, from: number): number {
	// `name` comes out of OPENING_TAG: letters and digits only.
	const tag = new RegExp(`<(/?)${name}(\\s[^>]*)?>`, 'gi');
	tag.lastIndex = from;
	let depth = 1;
	let match = tag.exec(html);
	while (match !== null) {
		if (match[1] === '/') {
			depth--;
			if (depth === 0) return tag.lastIndex;
		} else if (!match[0].endsWith('/>')) {
			depth++;
		}
		match = tag.exec(html);
	}
	return -1;
}

/**
 * The text up to and including its last `>`. Every tag pattern ends on a `>`, so none matches
 * behind it, and a pattern searched only up to there never scans on from a `<` to a `>` that
 * does not come: from every `<` of an unclosed run that costs the square of the run's length.
 */
function throughLastTagEnd(html: string): string {
	return html.slice(0, html.lastIndexOf('>') + 1);
}

/** `html` with every match of the global `pattern` replaced; the pattern must end on `>`. */
function replaceTags(html: string, pattern: RegExp, replacement: string): string {
	const head = throughLastTagEnd(html);
	return head.replace(pattern, replacement) + html.slice(head.length);
}

/** Removes whole elements, content included. `replacementFor` answers with what takes the
 *  element's place, or `null` to keep it. */
function removeElements(
	html: string,
	replacementFor: (name: string, attributes: string) => string | null,
): string {
	const head = throughLastTagEnd(html);
	const opening = new RegExp(OPENING_TAG.source, OPENING_TAG.flags);
	let result = '';
	let cursor = 0;
	let match = opening.exec(head);
	while (match !== null) {
		const name = (match[1] ?? '').toLowerCase();
		const attributes = match[2] ?? '';
		const replacement = attributes.endsWith('/') ? null : replacementFor(name, attributes);
		if (replacement !== null) {
			// Unclosed, the element runs to the end of the whole text.
			const end = elementEnd(head, name, opening.lastIndex);
			result += html.slice(cursor, match.index) + replacement;
			cursor = end === -1 ? html.length : end;
			opening.lastIndex = cursor;
		}
		match = opening.exec(head);
	}
	return result + html.slice(cursor);
}

/**
 * Whether a `class` attribute marks a pronunciation aid: a class that is `IPA` or has `IPA` as
 * one of its hyphen-separated parts, in any letter case. That covers the notation itself
 * (`IPA`, `IPA nowrap`) and the language label in front of it (`IPA-label`,
 * `IPA-label-small`); left in, the label reads "(German:)". A class that merely contains the
 * letters (`IPAddress`, `zipalign`) is ordinary text.
 *
 * The class names are per the markup of the IPA templates and unverified against the live
 * API.
 */
function isPronunciationClass(classes: string): boolean {
	return classes
		.toLowerCase()
		.split(/\s+/)
		.some((token) => token.split(/[-_]/).includes('ipa'));
}

/** Tags that separate blocks of text. They become a space: stripped to nothing, the last
 *  sentence of one paragraph would run into the first word of the next. The self-closed form
 *  without a space (`<br/>`) is a separator like the others. */
const BLOCK_TAG = /<\/?(?:p|br|li|ul|ol|dl|dt|dd|div|blockquote|table|tr|td|th)(?:\s[^>]*|\/)?>/gi;
/** Any other tag, stripped to nothing. */
const ANY_TAG = /<[^>]+>/g;

/** The text with every `<!-- … -->` comment replaced by `replacement`, in one forward pass. An
 *  opener that never closes stays, for the tag strip (every later opener has no close
 *  either). */
function replaceComments(html: string, replacement: string): string {
	let result = '';
	let cursor = 0;
	for (;;) {
		const open = html.indexOf('<!--', cursor);
		if (open === -1) return result + html.slice(cursor);
		const close = html.indexOf('-->', open + 4);
		if (close === -1) return result + html.slice(cursor);
		result += html.slice(cursor, open) + replacement;
		cursor = close + 3;
	}
}

/**
 * The text without what is not text: C0 control characters (tab, line feed and carriage
 * return are whitespace and stay) and DEL, and UTF-16 surrogates that are not part of a pair.
 * Numeric references such as `&#0;` or `&#xD800;` decode to them.
 */
function withoutNonText(text: string): string {
	let result = '';
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(index + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				result += text.slice(index, index + 2);
				index++;
			}
			continue;
		}
		if (code >= 0xdc00 && code <= 0xdfff) continue;
		if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) continue;
		result += text[index];
	}
	return result;
}

// --- Plain text --------------------------------------------------------------------------

const SLASH_OPENERS = '([,;:（';

/**
 * Removes `/…/` groups that hold phonetic notation. A pair of slashes alone is no evidence:
 * "EX/IT … and/or" has two of them around ordinary words. A group is removed only when it
 * contains an IPA character, opens at the start of a word and does not close into one.
 */
function removeSlashNotation(text: string): string {
	let result = '';
	let cursor = 0;
	let open = text.indexOf('/');
	while (open !== -1) {
		const close = text.indexOf('/', open + 1);
		if (close === -1) break;
		const inner = text.slice(open + 1, close);
		const before = text[open - 1];
		const opensGroup =
			before === undefined || before === CUT || /\s/.test(before) || SLASH_OPENERS.includes(before);
		if (
			opensGroup &&
			!inner.includes('\n') &&
			IPA_CHARACTER.test(inner) &&
			!isWordCharacter(text[close + 1])
		) {
			result += text.slice(cursor, open) + CUT;
			cursor = close + 1;
			open = text.indexOf('/', cursor);
		} else {
			// The closing slash may be the opening one of the real group.
			open = close;
		}
	}
	return result + text.slice(cursor);
}

/** `[…]` groups holding phonetic notation, and the empty `[]` a removed span leaves behind. */
function removeBracketNotation(text: string): string {
	return text.replace(/\[([^[\]]*)\]/g, (match, inner: string) => {
		const content = withoutCuts(inner);
		return content.trim() === '' || IPA_CHARACTER.test(content) ? CUT : match;
	});
}

const CLOSER_OF: Readonly<Record<string, string>> = { '(': ')', '（': '）' };
/** What separates the parts of a parenthetical ("German: …; born 1998"), CJK forms included. */
const PART_SEPARATORS = ';,；，';

/**
 * A parenthetical with the parts dropped that `isShell` calls the shell of a removed notation
 * ("German: ", "英語："), each with its separator. Only a part that holds a `CUT` is judged:
 * the shell is what a removal left, never text that was there on its own.
 */
function withoutShellParts(inner: string, isShell: (part: string) => boolean): string {
	if (!inner.includes(CUT)) return inner;
	const parts: { text: string; separator: string }[] = [];
	let start = 0;
	for (let index = 0; index < inner.length; index++) {
		if (PART_SEPARATORS.includes(inner[index] as string)) {
			parts.push({ text: inner.slice(start, index), separator: inner[index] as string });
			start = index + 1;
		}
	}
	parts.push({ text: inner.slice(start), separator: '' });
	const shell = parts.map((part) => part.text.includes(CUT) && isShell(withoutCuts(part.text)));
	if (!shell.includes(true)) return inner;
	let result = '';
	parts.forEach((part, index) => {
		if (!shell[index]) {
			result += part.text + part.separator;
			return;
		}
		// The last part goes with the separator in front of it, every other with its own.
		if (index === parts.length - 1) {
			const previous = parts[index - 1];
			if (previous !== undefined && !shell[index - 1]) {
				result = result.slice(0, result.length - previous.separator.length);
			}
		}
		result += CUT;
	});
	return result;
}

/**
 * How deep parentheticals are judged one by one. A deeper one is judged as part of the one
 * around it: article text nests two or three deep, and judging every level of a deeper
 * nesting would read its inner text once per level.
 */
const MAX_JUDGED_DEPTH = 8;

interface OpenParenthetical {
	opener: string;
	closer: string;
	/** The text since the opener, as pieces: joined once, when the parenthetical closes. */
	pieces: string[];
}

/** Removes the parentheticals `shouldRemove` names, innermost first; an outer one is judged on
 *  its text after the inner ones were handled. Balanced by counting, so a nested pair does not
 *  end the outer group early. ASCII and fullwidth pairs are each their own pair. A kept one
 *  loses the shells `isShell` names. `inner` is handed over without `CUT`s. One that never
 *  closes stays as it is. */
function removeParentheticals(
	text: string,
	shouldRemove: (inner: string) => boolean,
	isShell: (part: string) => boolean,
): string {
	const root: string[] = [];
	const open: OpenParenthetical[] = [];
	/** The closers of the parentheticals opened beyond `MAX_JUDGED_DEPTH`, innermost last:
	 *  counted, so their closers are not taken for the closer of a judged one. */
	const deeper: string[] = [];
	let cursor = 0;
	for (let index = 0; index < text.length; index++) {
		const character = text[index] as string;
		const closer = CLOSER_OF[character];
		const top = open[open.length - 1];
		if (closer !== undefined) {
			if (open.length >= MAX_JUDGED_DEPTH) {
				deeper.push(closer);
				continue;
			}
			(top?.pieces ?? root).push(text.slice(cursor, index));
			open.push({ opener: character, closer, pieces: [] });
			cursor = index + 1;
		} else if (deeper.length > 0) {
			if (character === deeper[deeper.length - 1]) deeper.pop();
		} else if (top !== undefined && character === top.closer) {
			open.pop();
			top.pieces.push(text.slice(cursor, index));
			cursor = index + 1;
			const inner = top.pieces.join('');
			const parent = open[open.length - 1]?.pieces ?? root;
			if (shouldRemove(withoutCuts(inner))) parent.push(CUT);
			else parent.push(top.opener + withoutShellParts(inner, isShell) + character);
		}
	}
	(open[open.length - 1]?.pieces ?? root).push(text.slice(cursor));
	// The ones that never closed, as they were.
	for (let depth = open.length - 1; depth >= 0; depth--) {
		const unclosed = open[depth] as OpenParenthetical;
		(open[depth - 1]?.pieces ?? root).push(unclosed.opener + unclosed.pieces.join(''));
	}
	return root.join('');
}

const CLOSING_PUNCTUATION = '.,;:)）、。，；：';

// The healed text is built as a list of pieces and joined once: a removal looks at the END of
// the text so far, and rebuilding the whole text at every removal would be quadratic.

function lastCharacterOf(pieces: readonly string[]): string | undefined {
	const last = pieces[pieces.length - 1];
	return last === undefined ? undefined : last[last.length - 1];
}

function endsWithSpace(pieces: readonly string[]): boolean {
	const last = lastCharacterOf(pieces);
	return last !== undefined && /\s/.test(last);
}

function trimEndOf(pieces: string[]): void {
	while (pieces.length > 0) {
		const trimmed = (pieces.pop() as string).trimEnd();
		if (trimmed !== '') {
			pieces.push(trimmed);
			return;
		}
	}
}

function dropLastCharacter(pieces: string[]): void {
	const rest = (pieces.pop() ?? '').slice(0, -1);
	if (rest !== '') pieces.push(rest);
}

function append(pieces: string[], piece: string): void {
	if (piece !== '') pieces.push(piece);
}

/**
 * Joins the text in front of a removal (`pieces`) with the text behind it: one space where
 * either side had one (`spaced`: a run of removals in between had one), none in front of
 * closing punctuation or behind an opening parenthesis, no separator directly behind an
 * opening parenthesis, at the start of the text, or behind a separator or colon (an aside
 * between two commas leaves one), and an opening parenthesis that the removal left empty goes
 * with its partner.
 */
function joinAtCut(pieces: string[], right: string, spaced: boolean): void {
	let after = right;
	let spaceCarried = spaced;
	for (;;) {
		const space = spaceCarried || endsWithSpace(pieces) || /^\s/.test(after);
		spaceCarried = false;
		trimEndOf(pieces);
		after = after.trimStart();
		const last = lastCharacterOf(pieces);
		const first = after[0];
		if (last === '(' || last === '（') {
			if (first !== undefined && PART_SEPARATORS.includes(first)) {
				after = after.slice(1);
				continue;
			}
			if (first === ')' || first === '）') {
				// The space in front of the "(" is the one that now separates.
				dropLastCharacter(pieces);
				after = after.slice(1);
				spaceCarried = endsWithSpace(pieces);
				continue;
			}
			append(pieces, after);
			return;
		}
		if (
			first !== undefined &&
			PART_SEPARATORS.includes(first) &&
			(last === undefined || last === ':' || last === '：' || PART_SEPARATORS.includes(last))
		) {
			after = after.slice(1);
			spaceCarried = space;
			continue;
		}
		if (pieces.length === 0 || first === undefined || CLOSING_PUNCTUATION.includes(first)) {
			append(pieces, after);
			return;
		}
		append(pieces, (space ? ' ' : '') + after);
		return;
	}
}

/**
 * Whitespace collapsed to single spaces, the separators and empty pairs left directly inside
 * a parenthesis by a removal the API made ("( ; born 1998)", "( )"), and the gaps at every
 * `CUT`. Nothing else in the text is touched.
 */
function heal(text: string): string {
	const parts = text
		.replace(/\s+/g, ' ')
		.replace(/\(\s*[;,]\s*/g, '(')
		.replace(/\(\s*\)/g, CUT)
		.split(CUT);
	const pieces: string[] = [];
	append(pieces, parts[0] ?? '');
	let spaced = false;
	for (let index = 1; index < parts.length; index++) {
		const part = parts[index] as string;
		// A run of removals is one removal: its spaces carry over to the next part.
		if (part.trim() === '' && index < parts.length - 1) {
			spaced ||= part !== '';
			continue;
		}
		joinAtCut(pieces, part, spaced);
		spaced = false;
	}
	return pieces.join('').trim();
}

/** The parts of a parenthetical's text, split at its separators. */
function partsOf(content: string): string[] {
	return content.split(/[;,\uff1b\uff0c]/);
}

/** A parenthetical the API's cut ran into is one clause. A `(` further back that never closes
 *  is a stray one (an emoticon, a typo): the text behind it stays, and the sentence trim deals
 *  with a cut text. */
const MAX_CUT_OFF_PARENTHETICAL_LENGTH = 300;

/**
 * The index of the parenthetical that opens and runs to the end of the text without closing,
 * or -1: the first `(` or `（` behind the last close. Only the END of the text is looked at: a
 * `(` that is followed by a close anywhere is not a cut-off parenthetical, whatever the count
 * of the pairs says.
 */
function trailingUnclosedParenthesis(text: string): number {
	const lastClose = Math.max(text.lastIndexOf(')'), text.lastIndexOf('）'));
	const ascii = text.indexOf('(', lastClose + 1);
	const fullwidth = text.indexOf('（', lastClose + 1);
	if (ascii === -1) return fullwidth;
	return fullwidth === -1 ? ascii : Math.min(ascii, fullwidth);
}

/** Terminators of scripts written without spaces: the next sentence follows directly. */
function takesNoSpace(terminator: string): boolean {
	return /^[\u3000-\u303f\uff00-\uffef]/.test(terminator);
}

/**
 * `index` moved past the run of closing marks that starts there, for any number of indexes of
 * one text: each position is looked at once, so a long run that every terminator in it would
 * otherwise walk to its end (a caller's mark that is also a terminator) stays linear.
 */
function closingMarkRuns(text: string, marks: readonly string[]): (index: number) => number {
	const ends = new Int32Array(text.length + 1).fill(-1);
	return (start) => {
		const run: number[] = [];
		let index = start;
		while ((ends[index] as number) === -1) {
			const mark = marks.find((candidate) => text.startsWith(candidate, index));
			if (mark === undefined) {
				ends[index] = index;
				break;
			}
			run.push(index);
			index += mark.length;
		}
		const end = ends[index] as number;
		for (const position of run) ends[position] = end;
		return end;
	};
}

/** Where the last complete sentence ends, or -1. A terminator counts only in front of
 *  whitespace (or, for one that takes no space, in front of anything), looked at past the
 *  closing marks behind it (`."`, `?”`): a dot inside "3.5" or "example.org" ends nothing.
 *  Abbreviations ("feat.", "Dr.") are not told apart: they count as sentence ends. */
function lastSentenceEnd(
	text: string,
	terminators: readonly string[],
	closingMarks: readonly string[],
): number {
	const pastClosingMarks = closingMarkRuns(text, closingMarks);
	let best = -1;
	for (const terminator of terminators) {
		let index = text.lastIndexOf(terminator);
		while (index !== -1) {
			const end = pastClosingMarks(index + terminator.length);
			const next = text[end];
			if (next !== undefined && (/\s/.test(next) || takesNoSpace(terminator))) {
				if (end > best) best = end;
				break;
			}
			if (index === 0) break;
			index = text.lastIndexOf(terminator, index - 1);
		}
	}
	return best;
}

const TRUNCATION_MARKER = /(?:\.\.\.|\u2026)\s*$/;
/**
 * Marks that close a quotation or a parenthetical BEHIND the sentence terminator: `."`, `?”`,
 * `.)`, `.»`. A text that ends on them is complete; judged on its very last character it
 * would be cut back by one sentence and lose a finished one ("Critics called it "a
 * triumph.""). A starting selection for Latin-script editions, not a full list.
 */
export const DEFAULT_CLOSING_MARKS: readonly string[] = ['"', "'", '\u201d', '\u2019', '\u00bb', ')', ']'];

/** `text` without the run of closing marks at its end. */
function withoutClosingMarks(text: string, marks: readonly string[]): string {
	let body = text;
	for (;;) {
		const mark = marks.find((candidate) => body.endsWith(candidate));
		if (mark === undefined) return body;
		body = body.slice(0, body.length - mark.length);
	}
}

/** `text` without the whitespace and removal marks at its end. */
function trimEndCuts(text: string): string {
	let end = text.length;
	while (end > 0 && (text[end - 1] === CUT || /\s/.test(text[end - 1] as string))) end--;
	return text.slice(0, end);
}

/** What `cleanWikipediaBiographyExtract` takes besides the HTML. */
export interface WikipediaCleanExtractOptions extends Pick<
	WikipediaBiographyOptions,
	'minLengthAfterSentenceTrim' | 'sentenceTerminators' | 'closingMarks'
> {
	/** The rules of the article's edition. Default: none (the neutral steps only). */
	rules?: WikipediaBiographyCleanupRules | undefined;
	/** Handed to `rules.transform`. Default: an article with empty fields. */
	article?: WikipediaArticle | undefined;
}

const CLEAN_FIELDS: readonly string[] = [
	'minLengthAfterSentenceTrim',
	'sentenceTerminators',
	'closingMarks',
	'rules',
	'article',
];

/**
 * The clean-up pipeline on its own: an HTML extract in, plain text out. For callers that
 * fetch extracts themselves or test their rules.
 *
 * Without `rules` only the neutral steps run: comments, elements with an `IPA` class and
 * headings are removed, tags stripped and entities decoded (in this order, so an escaped
 * `&lt;b&gt;` stays literal text), `/…/` and `[…]` groups holding phonetic characters and
 * empty parentheticals are removed (also one that is article text, such as a work titled
 * "( )"), and the text is brought to end on a sentence. Spaces are closed up only where
 * something was removed. `truncated` says the text is shorter than what was read: the API's
 * cut marker was there, or the end was trimmed back.
 * Throws `TypeError` when a list option or a rule list is not an array, and for a field no
 * options or rule object has.
 */
export function cleanWikipediaBiographyExtract(
	html: string,
	options?: WikipediaCleanExtractOptions,
): { readonly text: string; readonly truncated: boolean } {
	assertCallOptions('options', options, CLEAN_FIELDS);
	const rules = options?.rules;
	if (rules !== null) assertCallOptions('rules', rules, RULE_FIELDS);
	const pronunciationWords = ruleWords('pronunciationWords', rules?.pronunciationWords, true);
	const parentheticalWords = ruleWords('parentheticalWords', rules?.parentheticalWords, true);
	const parentheticalPrefixes = ruleWords('parentheticalPrefixes', rules?.parentheticalPrefixes, false);
	const terminators = stringList(
		'sentenceTerminators',
		options?.sentenceTerminators,
		DEFAULT_SENTENCE_TERMINATORS,
	);
	const closingMarks = stringList('closingMarks', options?.closingMarks, DEFAULT_CLOSING_MARKS);
	const minAfterTrim = options?.minLengthAfterSentenceTrim ?? DEFAULT_MIN_LENGTH_AFTER_SENTENCE_TRIM;

	// Comments go before the element scan: a tag inside one (`<!-- <span class="IPA"> -->`) is
	// not markup, and read as an opening tag it would take the text behind it along.
	const withoutComments = replaceComments(withoutCuts(typeof html === 'string' ? html : ''), ` ${CUT} `);

	// Pronunciation aids and headings go by STRUCTURE, which is why the extract is read as
	// HTML: flattened to plain text, a respelling is indistinguishable from content.
	const withoutElements = removeElements(withoutComments, (name, attributes) => {
		if (HEADING_NAME.test(name)) return ` ${CUT} `;
		const classes = attributeValue(attributes, 'class');
		if (classes !== undefined && isPronunciationClass(classes)) return CUT;
		if (pronunciationWords.length > 0 && (name === 'i' || name === 'span')) {
			const title = attributeValue(attributes, 'title');
			if (title !== undefined) {
				const text = decodeHtmlEntities(title).normalize('NFC').toLowerCase();
				if (pronunciationWords.some((word) => containsWord(text, word))) return CUT;
			}
		}
		return null;
	});

	// Tags first, entities second: the other way round an escaped tag in the article text
	// would be decoded and then stripped as markup.
	let text = withoutNonText(
		decodeHtmlEntities(replaceTags(replaceTags(withoutElements, BLOCK_TAG, ' '), ANY_TAG, '')),
	);

	let truncated = false;
	const ended = trimEndCuts(text);
	if (TRUNCATION_MARKER.test(ended)) {
		truncated = true;
		text = ended.replace(TRUNCATION_MARKER, '');
	}

	text = removeBracketNotation(removeSlashNotation(text));

	/**
	 * What is left of one part of a parenthetical whose notation was removed: nothing, a label
	 * that ends in a colon with nothing behind it ("German:", "\u82f1\u8a9e\uff1a"), or, with
	 * `pronunciationWords`, a label without the colon ("German pronunciation").
	 */
	function isShell(part: string): boolean {
		const residue = part.trim().normalize('NFC').toLowerCase();
		// Trimmed and ending in no colon: the label is the residue itself.
		if (residue === '' || residue.endsWith(':') || residue.endsWith('\uff1a')) return true;
		return pronunciationWords.some((word) => endsWithWord(residue, word));
	}

	text = removeParentheticals(
		text,
		(inner) => {
			// Nothing but shells: "(German:)", "(pronounced: ; )". No language rule is needed.
			if (partsOf(inner).every(isShell)) return true;
			// The separator behind a removed notation stays in the text ("(, born 1998)").
			const content = inner
				.replace(/^[\s;,；，]+/, '')
				.trim()
				.normalize('NFC');
			const lower = content.toLowerCase();
			// A prefix stands at the start of the parenthetical or of one of its `;` parts
			// ("(Jane Doe; born 1998)"), and is matched as written: "(born 1998)" is a birth
			// clause, "(Born to Shine, 2011)" an album.
			if (parentheticalPrefixes.length > 0) {
				const parts = content.split(/[;；]/).map((part) => part.trim());
				for (const prefix of parentheticalPrefixes) {
					if (parts.some((part) => startsWithWord(part, prefix))) return true;
				}
			}
			return parentheticalWords.some((word) => containsWord(lower, word));
		},
		isShell,
	);

	text = heal(text);

	// A trailing parenthetical that never closes is a cut-off one when the API cut the text,
	// or when no sentence ends inside it. Dropped before the sentence check, because an
	// abbreviation dot inside it ("… (engl.") passes for an end.
	const unclosed = trailingUnclosedParenthesis(text);
	if (
		unclosed !== -1 &&
		text.length - unclosed <= MAX_CUT_OFF_PARENTHETICAL_LENGTH &&
		(truncated || lastSentenceEnd(text.slice(unclosed), terminators, closingMarks) === -1)
	) {
		text = text.slice(0, unclosed).trim();
		truncated = true;
	}

	const sentenceBody = withoutClosingMarks(text, closingMarks);
	if (text !== '' && !terminators.some((terminator) => sentenceBody.endsWith(terminator))) {
		const end = lastSentenceEnd(text, terminators, closingMarks);
		// A cut that leaves almost nothing is worse than a text without its last full stop.
		if (end !== -1 && end >= minAfterTrim) {
			text = text.slice(0, end).trim();
			truncated = true;
		}
	}

	if (typeof rules?.transform === 'function') {
		text = rules.transform(text, options?.article ?? { language: '', title: '' });
	}
	return { text, truncated };
}
