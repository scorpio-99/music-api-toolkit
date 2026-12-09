import { decodeHtmlEntities } from '../core/index';
import type { WikipediaArticle, WikipediaBiographyCleanupRules, WikipediaBiographyOptions } from './types';

// Engine constraints for everything in this file: the code runs on Hermes and on older
// Safari, so no regex lookbehind and no `\p{…}` class. Whole-word matching is done with
// string operations and an explicit letter test; caller-supplied words therefore never enter
// a pattern and need no escaping. Input is bounded (`maxChars` plus markup), and no pattern
// nests quantifiers over the same class.

export const DEFAULT_SENTENCE_TERMINATORS: readonly string[] = ['.', '!', '?', '。', '！', '？', '।', '۔'];
/** A cut back to the last sentence end must leave at least this much text. */
export const DEFAULT_MIN_LENGTH_AFTER_SENTENCE_TRIM = 122;

/** Phonetic notation: IPA Extensions and Spacing Modifier Letters, which hold the stress and
 *  length marks (ˈ ˌ ː) too. */
const IPA_CHARACTER = /[\u0250-\u02ff]/;
/** Scripts that write words with letters that have no case. Scripts written without spaces
 *  (Han, kana, Thai) are left out on purpose: a rule word is meant to match inside a run of
 *  them. */
function isCaselessLetter(character: string): boolean {
	const code = character.charCodeAt(0);
	// Combining marks, Hebrew to N'Ko, the Indic blocks.
	return (
		(code >= 0x0300 && code <= 0x036f) ||
		(code >= 0x0590 && code <= 0x07ff) ||
		(code >= 0x0900 && code <= 0x0dff)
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

function lowered(words: readonly string[] | undefined): string[] {
	const result: string[] = [];
	for (const word of words ?? []) {
		if (typeof word !== 'string') continue;
		const value = word.trim().toLowerCase();
		if (value !== '') result.push(value);
	}
	return result;
}

// --- Markup ------------------------------------------------------------------------------

const OPENING_TAG = /<([a-z][a-z0-9]*)(\s[^>]*)?>/gi;
const HEADING_NAME = /^h[1-6]$/;

function attributeValue(attributes: string, name: 'class' | 'title'): string | undefined {
	const pattern =
		name === 'class'
			? /(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i
			: /(?:^|\s)title\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
	const match = pattern.exec(attributes);
	return match === null ? undefined : (match[1] ?? match[2] ?? match[3]);
}

/**
 * The index just behind the close tag that matches an element opened before `from`.
 * Counts depth: a non-greedy "up to the next close tag" stops at the close of a NESTED element
 * of the same name and leaves the tail of the outer one in the text. An element that is never
 * closed runs to the end.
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
	return html.length;
}

/** Removes whole elements, content included. `replacementFor` answers with what takes the
 *  element's place, or `null` to keep it. */
function removeElements(
	html: string,
	replacementFor: (name: string, attributes: string) => string | null,
): string {
	const opening = new RegExp(OPENING_TAG.source, OPENING_TAG.flags);
	let result = '';
	let cursor = 0;
	let match = opening.exec(html);
	while (match !== null) {
		const name = (match[1] ?? '').toLowerCase();
		const attributes = match[2] ?? '';
		const replacement = attributes.endsWith('/') ? null : replacementFor(name, attributes);
		if (replacement !== null) {
			const end = elementEnd(html, name, opening.lastIndex);
			result += html.slice(cursor, match.index) + replacement;
			cursor = end;
			opening.lastIndex = end;
		}
		match = opening.exec(html);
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

// --- Plain text --------------------------------------------------------------------------

const SLASH_OPENERS = '([,;:';

function skipSeparator(text: string, from: number): number {
	let index = from;
	if (text[index] === ';' || text[index] === ',') index++;
	while (index < text.length && /\s/.test(text[index] ?? '')) index++;
	return index;
}

/**
 * Removes `/…/` groups that hold phonetic notation. A pair of slashes alone is no evidence:
 * "AC/DC … and/or" has two of them around ordinary words. A group is removed only when it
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
		const opensGroup = before === undefined || /\s/.test(before) || SLASH_OPENERS.includes(before);
		if (
			opensGroup &&
			!inner.includes('\n') &&
			IPA_CHARACTER.test(inner) &&
			!isWordCharacter(text[close + 1])
		) {
			result += text.slice(cursor, open);
			cursor = skipSeparator(text, close + 1);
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
	return text.replace(/\[([^[\]]*)\][;,]?\s*/g, (match, inner: string) =>
		inner.trim() === '' || IPA_CHARACTER.test(inner) ? '' : match,
	);
}

/** Removes the parentheticals `shouldRemove` names, innermost first; an outer one is judged on
 *  its text after the inner ones were handled. Balanced by counting, so a nested pair does not
 *  end the outer group early. */
function removeParentheticals(text: string, shouldRemove: (inner: string) => boolean): string {
	let result = '';
	const starts: number[] = [];
	for (const character of text) {
		if (character === '(') {
			starts.push(result.length);
			result += character;
		} else if (character === ')' && starts.length > 0) {
			const start = starts.pop() as number;
			if (shouldRemove(result.slice(start + 1))) result = result.slice(0, start);
			else result += character;
		} else {
			result += character;
		}
	}
	return result;
}

function heal(text: string): string {
	return text
		.replace(/\(\s*[;,]\s*/g, '(')
		.replace(/\(\s*\)/g, '')
		.replace(/\s+/g, ' ')
		.replace(/\s+([.,;:)])/g, '$1')
		.replace(/\(\s+/g, '(')
		.trim();
}

/**
 * What is left of a parenthetical whose content was removed: nothing, separators only, or a
 * label that ends in a colon with nothing behind it ("(German:)", "(pronounced: ; )").
 * `content` is the text between the parentheses.
 */
function isEmptiedParenthetical(content: string): boolean {
	const residue = content.replace(/[\s;,]+$/, '');
	return residue === '' || residue.endsWith(':') || residue.endsWith('\uff1a');
}

/**
 * The index of a parenthetical that opens and runs to the end of the text without closing,
 * or -1: the first `(` behind the last `)`.
 *
 * Only the END of the text is looked at. A `(` that is followed by a `)` anywhere is not a
 * cut-off parenthetical, whatever the count of the pairs says: one unmatched `(` early in the
 * text ("a hit :-( in 1990 (her debut)") would otherwise take everything behind it along.
 */
function trailingUnclosedParenthesis(text: string): number {
	return text.indexOf('(', text.lastIndexOf(')') + 1);
}

/** Terminators of scripts written without spaces: the next sentence follows directly. */
function takesNoSpace(terminator: string): boolean {
	return /^[\u3000-\u303f\uff00-\uffef]/.test(terminator);
}

/** Where the last complete sentence ends, or -1. A terminator counts only in front of
 *  whitespace (or, for one that takes no space, in front of anything): a dot inside
 *  "3.5" or "example.org" ends nothing. */
function lastSentenceEnd(text: string, terminators: readonly string[]): number {
	let best = -1;
	for (const terminator of terminators) {
		let index = text.lastIndexOf(terminator);
		while (index !== -1) {
			const end = index + terminator.length;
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

export interface WikipediaCleanExtractOptions extends Pick<
	WikipediaBiographyOptions,
	'minLengthAfterSentenceTrim' | 'sentenceTerminators' | 'closingMarks'
> {
	rules?: WikipediaBiographyCleanupRules;
	/** Handed to `rules.transform`. Default: an article with empty fields. */
	article?: WikipediaArticle;
}

/**
 * The clean-up pipeline on its own: an HTML extract in, plain text out. For callers that
 * fetch extracts themselves or test their rules.
 *
 * Without `rules` only the neutral steps run: comments, elements with an `IPA` class and
 * headings are removed, tags stripped and entities decoded (in this order, so an escaped
 * `&lt;b&gt;` stays literal text), `/…/` and `[…]` groups holding phonetic characters and the
 * parentheticals those removals emptied are removed, and the text is brought to end on a
 * sentence. `truncated` says the text is shorter than what was read: the API's cut marker
 * was there, or the end was trimmed back.
 */
export function cleanWikipediaBiographyExtract(
	html: string,
	options?: WikipediaCleanExtractOptions,
): { text: string; truncated: boolean } {
	const rules = options?.rules;
	const pronunciationWords = lowered(rules?.pronunciationWords);
	const parentheticalWords = lowered(rules?.parentheticalWords);
	const parentheticalPrefixes = lowered(rules?.parentheticalPrefixes);
	const terminators = (options?.sentenceTerminators ?? DEFAULT_SENTENCE_TERMINATORS).filter(
		(terminator) => typeof terminator === 'string' && terminator !== '',
	);
	const closingMarks = (options?.closingMarks ?? DEFAULT_CLOSING_MARKS).filter(
		(mark) => typeof mark === 'string' && mark !== '',
	);
	const minAfterTrim = options?.minLengthAfterSentenceTrim ?? DEFAULT_MIN_LENGTH_AFTER_SENTENCE_TRIM;

	// Comments go before the element scan: a tag inside one (`<!-- <span class="IPA"> -->`) is
	// not markup, and read as an opening tag it would take the text behind it along.
	const withoutComments = (typeof html === 'string' ? html : '').replace(/<!--[\s\S]*?-->/g, ' ');

	// Pronunciation aids and headings go by STRUCTURE, which is why the extract is read as
	// HTML: flattened to plain text, a respelling is indistinguishable from content.
	const withoutElements = removeElements(withoutComments, (name, attributes) => {
		if (HEADING_NAME.test(name)) return ' ';
		const classes = attributeValue(attributes, 'class');
		if (classes !== undefined && isPronunciationClass(classes)) return '';
		if (pronunciationWords.length > 0 && (name === 'i' || name === 'span')) {
			const title = attributeValue(attributes, 'title');
			if (title !== undefined) {
				const text = decodeHtmlEntities(title).toLowerCase();
				if (pronunciationWords.some((word) => containsWord(text, word))) return '';
			}
		}
		return null;
	});

	// Tags first, entities second: the other way round an escaped tag in the article text
	// would be decoded and then stripped as markup.
	let text = decodeHtmlEntities(withoutElements.replace(BLOCK_TAG, ' ').replace(/<[^>]+>/g, ''));

	let truncated = false;
	if (TRUNCATION_MARKER.test(text)) {
		truncated = true;
		text = text.replace(TRUNCATION_MARKER, '');
	}

	text = removeBracketNotation(removeSlashNotation(text));

	text = removeParentheticals(text, (inner) => {
		const content = inner.trim().toLowerCase();
		// The shell of a removed notation: "(German:)". No language rule is needed to see it.
		if (isEmptiedParenthetical(content)) return true;
		// A label whose notation is gone, without the colon: "(German pronunciation)".
		const label = content.replace(/[\s:]+$/, '');
		if (pronunciationWords.some((word) => endsWithWord(label, word))) return true;
		if (parentheticalPrefixes.some((prefix) => content.startsWith(prefix))) return true;
		return parentheticalWords.some((word) => containsWord(content, word));
	});

	text = heal(text);

	// A trailing parenthetical that never closes is a cut-off one. Dropped before the
	// sentence check, because an abbreviation dot inside it ("… (engl.") passes for an end.
	const unclosed = trailingUnclosedParenthesis(text);
	if (unclosed !== -1) {
		text = text.slice(0, unclosed).trim();
		truncated = true;
	}

	const sentenceBody = withoutClosingMarks(text, closingMarks);
	if (text !== '' && !terminators.some((terminator) => sentenceBody.endsWith(terminator))) {
		const end = lastSentenceEnd(text, terminators);
		// A cut that leaves almost nothing is worse than a text without its last full stop.
		if (end !== -1 && end >= minAfterTrim) {
			text = text.slice(0, end).trim();
			truncated = true;
		}
	}

	if (typeof rules?.transform === 'function') {
		text = rules.transform(text, options?.article ?? { lang: '', title: '' });
	}
	return { text, truncated };
}
