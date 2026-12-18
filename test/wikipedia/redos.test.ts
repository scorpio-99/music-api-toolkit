import { describe, expect, it } from 'vitest';
import {
	cleanWikipediaBiographyExtract,
	wikipediaArticleUrl,
	WIKIPEDIA_DE_BIOGRAPHY_CLEANUP,
	WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
	type WikipediaCleanExtractOptions,
} from '../../src/wikipedia/index';

/**
 * The clean-up on 100 kB built to make a scan restart at every position: markup that never
 * closes, nesting, separator and mark runs. A linear step takes a few milliseconds on these; a
 * quadratic one took seconds to minutes (`'<a '` repeated: 66 s on 180 kB). The bound is loose so
 * a slow CI machine does not fail it.
 */
const N = 100_000;
const BOUND_MS = 1_000;
/** Each case group runs many inputs: room for a loaded machine, not for a quadratic step. */
const GROUP_TIMEOUT_MS = 30_000;

function run(text: string, length = N): string {
	return text.repeat(Math.ceil(length / text.length)).slice(0, length);
}

function timed(task: () => unknown): number {
	const started = performance.now();
	try {
		task();
	} catch {
		// A refusal is a fine answer; only the time counts.
	}
	return performance.now() - started;
}

const ADVERSARIAL: Record<string, string> = {
	'<': run('<'),
	'<a ': run('<a '),
	'<a': run('<a'),
	'<br ': run('<br '),
	'<span ': run('<span '),
	'<a b="': run('<a b="'),
	'<a then attributes': `<a ${run('x=y ')}`,
	'spaces inside a tag': `<span${' '.repeat(N)}>x</span>`,
	'spaces behind an attribute name': `<span a${' '.repeat(N)}>x</span>`,
	'<!--': run('<!--'),
	'<!-': run('<!-'),
	'an IPA element that never closes, nested': `<span class="IPA">${run('<span>')}`,
	'IPA openers': run('<span class="IPA">'),
	'heading openers': run('<h2><h2>'),
	'nested spans': run('<span>', N / 2) + run('</span>', N / 2),
	'class tokens': `<span class="${run('x ')}">x</span>`,
	'title words': `<i title="${run('pronunciation ')}">x</i>`,
	'(': run('('),
	')': run(')'),
	'(a': run('(a'),
	'(a)': run('(a)'),
	'(;': run('(; '),
	'nested parentheticals': run('(a ', N / 2) + run(')', N / 2),
	'nested fullwidth parentheticals': run('（a ', N / 2) + run('）', N / 2),
	'mixed pairs': run('(（[ɪ]）'),
	'unmatched mixed pairs': run('(', N / 2) + '[ɪ]' + run('）', N / 2),
	'colon run in a parenthetical': `a (${run(': ')}x)`,
	'semicolon run in a parenthetical': `a (${run('; ')}x)`,
	'label run': `(${run('German: [ɪ]; ')})`,
	'born prefixes': run('(born '),
	'[': run('['),
	'[ɪ': run('[ɪ'),
	'/ɪ': run('/ɪ'),
	'/ɪ/x': run('/ɪ/x'),
	'cut runs': run('[] '),
	'cuts and words': run('[ɪ] a '),
	'spaces between cuts': run('<!---->  '),
	'.': run('.'),
	'. ': run('. '),
	'...': run('...'),
	'a.': run('a.'),
	'a closing mark run': `a${run('"')}`,
	'terminators and marks': run('."'),
	'&#': run('&#'),
	'&amp;': run('&amp;'),
	spaces: `a${' '.repeat(N)}b`,
	'lone surrogates': run('\ud800'),
	paragraphs: run('<p>a. </p>'),
};

const RULES: Record<string, WikipediaCleanExtractOptions> = {
	'no rules': {},
	'the English preset': { rules: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP },
	'the German preset': { rules: WIKIPEDIA_DE_BIOGRAPHY_CLEANUP },
	'words of its own': {
		rules: {
			pronunciationWords: ['pronunciation', 'listen'],
			parentheticalWords: ['born', 'a'],
			parentheticalPrefixes: ['born', 'x'],
		},
	},
};

describe('the clean-up on adversarial input', () => {
	it.each(Object.entries(RULES))(
		'stays linear with %s',
		(_name, options) => {
			const slow: string[] = [];
			for (const [name, text] of Object.entries(ADVERSARIAL)) {
				const ms = timed(() => cleanWikipediaBiographyExtract(text, options));
				if (ms >= BOUND_MS) slow.push(`${name}: ${Math.round(ms)} ms`);
			}
			expect(slow).toEqual([]);
		},
		GROUP_TIMEOUT_MS,
	);

	it('stays linear when the sentence terminator is also a closing mark', () => {
		const ms = timed(() => cleanWikipediaBiographyExtract(run('.'), { closingMarks: ['.'] }));
		expect(ms).toBeLessThan(BOUND_MS);
	});

	it('stays linear in a long word list', () => {
		const words = Array.from({ length: 50 }, (_, index) => `w${index}`);
		const ms = timed(() =>
			cleanWikipediaBiographyExtract(run('(a b c d e) '), {
				rules: { parentheticalWords: words, parentheticalPrefixes: words },
			}),
		);
		expect(ms).toBeLessThan(BOUND_MS);
	});
});

describe('the clean-up keeps its reading of broken markup', () => {
	function clean(html: string): string {
		return cleanWikipediaBiographyExtract(html, { minLengthAfterSentenceTrim: 0 }).text;
	}

	it('reads a tag to its `>`, over a `<` inside it', () => {
		expect(clean('<p>Example <a href="x"<b>bold</b> plays.</p>')).toBe('Example bold plays.');
	});

	it('removes an IPA element whose tag runs over another to the end', () => {
		expect(clean('<p>Example <span class="IPA" <i>x</i> plays.</p>')).toBe('Example');
	});

	it('keeps the text behind an element that closes on the last `>`', () => {
		expect(clean('Example <span class="IPA">ˈɛɡ</span> plays rock')).toBe('Example plays rock');
	});

	it('strips an unclosed comment opener as a tag, up to the next `>`', () => {
		expect(clean('<p>Alpha <!--beta gamma <b>delta</b> epsilon.</p>')).toBe('Alpha delta epsilon.');
	});

	it('judges a parenthetical nested ten deep as before', () => {
		const deep = `${'('.repeat(10)}<span class="IPA">ˈɛɡ</span>${')'.repeat(10)}`;
		expect(clean(`<p>Example ${deep} plays.</p>`)).toBe('Example plays.');
		const kept = `${'(x '.repeat(11)}(<span class="IPA">ˈɛɡ</span>)${' y)'.repeat(11)}`;
		expect(clean(`<p>Example ${kept} plays.</p>`)).toBe(
			`Example ${'(x '.repeat(10)}(x y)${' y)'.repeat(10)} plays.`,
		);
	});
});

describe('article URLs on adversarial titles', () => {
	it.each([
		['underscores', run('_')],
		['spaces', run(' ')],
		['slashes and colons', run('/:')],
		['bidi controls', run('‎a')],
		['surrogate pairs', run('🎸')],
	])('stay linear on %s', (_name, title) => {
		expect(timed(() => wikipediaArticleUrl('en', title))).toBeLessThan(BOUND_MS);
		expect(timed(() => wikipediaArticleUrl(run('a-'), title))).toBeLessThan(BOUND_MS);
	});
});
