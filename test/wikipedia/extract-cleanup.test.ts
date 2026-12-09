import { describe, expect, it } from 'vitest';
import {
	cleanBiographyExtract,
	deBiographyCleanup,
	enBiographyCleanup,
	mergeCleanupRules,
	type WikipediaArticle,
} from '../../src/wikipedia/index';
import { prose } from './fixtures';

/** The cleaned text with no sentence trimming in the way. */
function clean(html: string, rules?: Parameters<typeof cleanBiographyExtract>[1]): string {
	return cleanBiographyExtract(html, { minLengthAfterSentenceTrim: 0, ...rules }).text;
}

describe('pronunciation elements', () => {
	it('removes an element with the class IPA', () => {
		expect(clean('<p>Beispielband <span class="IPA nowrap">[ˈbaɪ̯ʃpiːl]</span> is a band.</p>')).toBe(
			'Beispielband is a band.',
		);
	});

	it('removes a nested IPA span whole, not up to the first close tag', () => {
		const html =
			'<p>Example <span class="IPA"><span lang="en-fonipa"><span title="stress">ˈɛɡ</span>zæmpəl</span> tail</span> plays rock.</p>';
		expect(clean(html)).toBe('Example plays rock.');
	});

	it('matches the class as a token', () => {
		expect(clean('<p>The <span class="IPAddress">address</span> stays.</p>')).toBe('The address stays.');
	});

	it('removes an unclosed IPA element to the end instead of leaking its content', () => {
		expect(clean('<p>Example band.</p> <span class="IPA">ˈɛɡ')).toBe('Example band.');
	});

	it('leaves a pronunciation-titled element alone without rules', () => {
		const html = '<p>Example (<i title="English pronunciation respelling">ig-ZAM-pul</i>) is a band.</p>';
		expect(clean(html)).toBe('Example (ig-ZAM-pul) is a band.');
	});

	it('removes a pronunciation-titled <i> or <span> with rules', () => {
		const italic =
			'<p>Example (<i title="English pronunciation respelling">ig-ZAM-pul</i>) is a band.</p>';
		const span = '<p>Beispiel (<span title="Aussprache">BAI-shpeel</span>) ist eine Band.</p>';
		expect(clean(italic, { rules: enBiographyCleanup })).toBe('Example is a band.');
		expect(clean(span, { rules: deBiographyCleanup })).toBe('Beispiel ist eine Band.');
	});

	it('reads the title attribute, not any attribute', () => {
		const html = '<p>Example <span data-note="pronunciation">kept</span> here.</p>';
		expect(clean(html, { rules: enBiographyCleanup })).toBe('Example kept here.');
	});

	it('removes the label a removed notation leaves behind', () => {
		const html =
			'<p>Beispielband (<small>German pronunciation: </small><span class="IPA">[ˈbaɪ̯ʃpiːl]</span>) is a band.</p>';
		expect(clean(html, { rules: enBiographyCleanup })).toBe('Beispielband is a band.');
		// Without rules the label is text like any other.
		expect(clean(html)).toBe('Beispielband (German pronunciation:) is a band.');
	});
});

describe('markup', () => {
	it('removes headings with their content', () => {
		expect(clean('<p>First part.</p><h2><span id="Career">Career</span></h2><p>Second part.</p>')).toBe(
			'First part. Second part.',
		);
	});

	it('keeps only the list words of an article that is a heading and a list', () => {
		const result = cleanBiographyExtract('<h2>Members</h2>\n<ul><li>A</li><li>B</li></ul>');
		expect(result.text).toBe('A B');
	});

	it('strips inline tags without a gap and separates blocks', () => {
		expect(clean('<p><b>The Example Band</b> is <i>very</i> loud.</p><p>It tours.</p>')).toBe(
			'The Example Band is very loud. It tours.',
		);
	});

	it('drops comments', () => {
		expect(clean('<p>Example band.</p><!-- \nreport <b>x</b> -->')).toBe('Example band.');
	});

	it('decodes entities after stripping, so an escaped tag stays text', () => {
		expect(clean('<p>Tom &amp; Jerry wrote &lt;b&gt;loud&lt;/b&gt; &#8211; twice&nbsp;over.</p>')).toBe(
			'Tom & Jerry wrote <b>loud</b> – twice over.',
		);
	});

	it('leaves an out-of-range numeric reference as written', () => {
		expect(clean('<p>Odd &#99999999; reference here.</p>')).toBe('Odd &#99999999; reference here.');
	});
});

describe('language rules', () => {
	const en = '<p>Jane Example (born 4 April 1998) is a stubborn singer.</p>';
	const de = '<p>Jana Beispiel (* 4. April 1998 in Musterstadt) ist eine Sängerin.</p>';

	it('leaves birth clauses untouched by default', () => {
		expect(clean(en)).toBe('Jane Example (born 4 April 1998) is a stubborn singer.');
		expect(clean(de)).toBe('Jana Beispiel (* 4. April 1998 in Musterstadt) ist eine Sängerin.');
	});

	it('removes them with the shipped rule sets', () => {
		expect(clean(en, { rules: enBiographyCleanup })).toBe('Jane Example is a stubborn singer.');
		expect(clean(de, { rules: deBiographyCleanup })).toBe('Jana Beispiel ist eine Sängerin.');
	});

	it('matches whole words only', () => {
		const html = '<p>The act (a stubborn newborn duo) plays on.</p>';
		expect(clean(html, { rules: enBiographyCleanup })).toBe('The act (a stubborn newborn duo) plays on.');
	});

	it('matches case-insensitively', () => {
		expect(clean('<p>Jane (Born 1998) sings.</p>', { rules: enBiographyCleanup })).toBe('Jane sings.');
	});

	it('matches a word that ends in a dot', () => {
		const rules = deBiographyCleanup;
		expect(clean('<p>Jana Beispiel (geb. 1990) singt.</p>', { rules })).toBe('Jana Beispiel singt.');
		expect(clean('<p>Jana Beispiel (geb.1990) singt.</p>', { rules })).toBe('Jana Beispiel singt.');
		expect(clean('<p>Die Band (angeb. 1990) spielt.</p>', { rules })).toBe(
			'Die Band (angeb. 1990) spielt.',
		);
	});

	it('matches a word with a non-ASCII letter, and not inside a longer word', () => {
		const rules = deBiographyCleanup;
		expect(clean('<p>Beispiel (bürgerlich Jana Muster) singt.</p>', { rules })).toBe('Beispiel singt.');
		expect(clean('<p>Beispiel (Bürgerlich Jana Muster) singt.</p>', { rules })).toBe('Beispiel singt.');
		expect(clean('<p>Die Band (gutbürgerliche Küche) kocht.</p>', { rules })).toBe(
			'Die Band (gutbürgerliche Küche) kocht.',
		);
	});

	it('treats a prefix or word with pattern characters as plain text', () => {
		const rules = { parentheticalPrefixes: ['*', '.+'], parentheticalWords: ['a.k.a.', '(c)'] };
		expect(clean('<p>One (* 1990) two (.+ odd) three (a.k.a. Four) five (xyz) six.</p>', { rules })).toBe(
			'One two three five (xyz) six.',
		);
	});

	it('removes a clause with a nested pair whole', () => {
		const html = '<p>Jane Example (born 4 April 1998 in Sampletown (Sample County)) sings.</p>';
		expect(clean(html, { rules: enBiographyCleanup })).toBe('Jane Example sings.');
	});

	it('applies to the whole text, not only the lead', () => {
		const html =
			'<p>The band formed in 2001.</p><p>Its drummer John Sample (born 1980) left in 2010.</p>';
		expect(clean(html, { rules: enBiographyCleanup })).toBe(
			'The band formed in 2001. Its drummer John Sample left in 2010.',
		);
	});
});

describe('phonetic notation in the text', () => {
	it('removes a slash group that holds phonetic characters', () => {
		expect(clean('<p>Example /ˈɛɡzæmpəl/ is a band.</p>')).toBe('Example is a band.');
		expect(clean('<p>Example (/ɪɡˈzɑːmpəl/; formed 2001) is a band.</p>')).toBe(
			'Example (formed 2001) is a band.',
		);
	});

	it('leaves text between ordinary slashes alone', () => {
		const text = 'AC/DC and rock/metal acts toured in 2001/2002 and/or later.';
		expect(clean(`<p>${text}</p>`)).toBe(text);
	});

	it('does not take ordinary slashes for the start of a later group', () => {
		expect(clean('<p>The rock/pop act Example /ˈɛɡzæmpəl/ plays and/or sings.</p>')).toBe(
			'The rock/pop act Example plays and/or sings.',
		);
	});

	it('does not remove words between slashes because one carries a phonetic letter', () => {
		const text = 'The pop/rock act from Hawaiʻi plays folk/soul music.';
		expect(clean(`<p>${text}</p>`)).toBe(text);
	});

	it('removes a bracket group that holds phonetic characters and keeps any other', () => {
		expect(clean('<p>Beispiel [ˈbaɪ̯ʃpiːl], a band [sic] here.</p>')).toBe('Beispiel a band [sic] here.');
	});

	it('removes the empty brackets a removed span leaves', () => {
		expect(clean('<p>Beispiel [<span class="IPA">ˈbaɪ̯</span>]; a band.</p>')).toBe('Beispiel a band.');
	});
});

describe('healing', () => {
	it('removes empty parentheses', () => {
		expect(clean('<p>Example (<span class="IPA">ˈɛɡ</span>) is a band.</p>')).toBe('Example is a band.');
	});

	it('closes the gap a removed lead-in leaves', () => {
		expect(clean('<p>Example (<span class="IPA">ˈɛɡ</span>; formed 2001) is a band.</p>')).toBe(
			'Example (formed 2001) is a band.',
		);
		expect(clean('<p>Example ( , x) is.</p>')).toBe('Example (x) is.');
	});

	it('collapses whitespace and removes it before punctuation', () => {
		expect(clean('<p>Example   band\n , loud ; fast : here ( now ) .</p>')).toBe(
			'Example band, loud; fast: here (now).',
		);
	});
});

describe('ending on a sentence', () => {
	const body = prose(3);

	it('cuts a text the API truncated back to its last sentence', () => {
		const result = cleanBiographyExtract(`<p>${body} The band then went on to rec...</p>`);
		expect(result).toEqual({ text: body, truncated: true });
	});

	it('knows the single-character marker too', () => {
		expect(cleanBiographyExtract(`<p>${body} The band then went…</p>`)).toEqual({
			text: body,
			truncated: true,
		});
	});

	it('reports a marker behind a complete sentence without cutting', () => {
		expect(cleanBiographyExtract(`<p>${body}...</p>`)).toEqual({ text: body, truncated: true });
	});

	it('leaves a complete text alone', () => {
		expect(cleanBiographyExtract(`<p>${body}</p>`)).toEqual({ text: body, truncated: false });
		expect(cleanBiographyExtract('<p>She asked: "Why not?"</p>')).toEqual({
			text: 'She asked: "Why not?"',
			truncated: false,
		});
	});

	it('keeps the text uncut when the cut would leave too little', () => {
		const short = 'A short sentence here. And then a tail without an end';
		expect(cleanBiographyExtract(`<p>${short}...</p>`)).toEqual({ text: short, truncated: true });
		expect(cleanBiographyExtract(`<p>${short}...</p>`, { minLengthAfterSentenceTrim: 10 })).toEqual({
			text: 'A short sentence here.',
			truncated: true,
		});
	});

	it('cuts when exactly the minimum remains', () => {
		const sentence = 'Twenty characters ok.';
		expect(sentence).toHaveLength(21);
		const html = `<p>${sentence} and a tail</p>`;
		expect(cleanBiographyExtract(html, { minLengthAfterSentenceTrim: 21 }).text).toBe(sentence);
		expect(cleanBiographyExtract(html, { minLengthAfterSentenceTrim: 22 }).text).toBe(
			`${sentence} and a tail`,
		);
	});

	it('returns a text without any sentence end uncut', () => {
		expect(
			cleanBiographyExtract('<p>No end in sight here</p>', { minLengthAfterSentenceTrim: 0 }),
		).toEqual({
			text: 'No end in sight here',
			truncated: false,
		});
		expect(
			cleanBiographyExtract('<p>No end in sight here...</p>', { minLengthAfterSentenceTrim: 0 }),
		).toEqual({ text: 'No end in sight here', truncated: true });
	});

	it('drops a trailing unclosed parenthetical before judging the end', () => {
		// The abbreviation dot would otherwise pass for the end of a sentence.
		const result = cleanBiographyExtract(`<p>${body} It signed to the label Sample Records (engl.</p>`);
		expect(result).toEqual({ text: body, truncated: true });
	});

	it('does not take a dot inside a number or a name for a sentence end', () => {
		const result = cleanBiographyExtract('<p>Released in 2001. Version 3.5 of example.org sold</p>', {
			minLengthAfterSentenceTrim: 0,
		});
		expect(result.text).toBe('Released in 2001.');
	});

	it('accepts ! and ? by default and only the given terminators otherwise', () => {
		const html = '<p>What a show! Was it loud? It was. And then the tail</p>';
		expect(cleanBiographyExtract(html, { minLengthAfterSentenceTrim: 0 }).text).toBe(
			'What a show! Was it loud? It was.',
		);
		const exclaimed = '<p>It was loud. What a show! And then the tail</p>';
		expect(cleanBiographyExtract(exclaimed, { minLengthAfterSentenceTrim: 0 }).text).toBe(
			'It was loud. What a show!',
		);
		expect(
			cleanBiographyExtract(exclaimed, { minLengthAfterSentenceTrim: 0, sentenceTerminators: ['.'] })
				.text,
		).toBe('It was loud.');
	});

	it('cuts at a terminator that takes no space', () => {
		const html = '<p>サンプルは日本のバンドである。二千一年に結成された。その後も活動を続けて</p>';
		expect(cleanBiographyExtract(html, { minLengthAfterSentenceTrim: 0 })).toEqual({
			text: 'サンプルは日本のバンドである。二千一年に結成された。',
			truncated: true,
		});
	});
});

describe('transform', () => {
	it('runs last, on the finished text, and receives the article', () => {
		const seen: { text: string; article: WikipediaArticle }[] = [];
		const article = { lang: 'en', title: 'The Example Band' };
		const result = cleanBiographyExtract(
			'<p><b>Example</b> (born 1990) plays. And then the tail...</p>',
			{
				minLengthAfterSentenceTrim: 0,
				article,
				rules: mergeCleanupRules(enBiographyCleanup, {
					transform: (text, given) => {
						seen.push({ text, article: given });
						return text.toUpperCase();
					},
				}),
			},
		);
		expect(seen).toEqual([{ text: 'Example plays.', article }]);
		expect(result).toEqual({ text: 'EXAMPLE PLAYS.', truncated: true });
	});
});

describe('mergeCleanupRules', () => {
	it('concatenates the lists', () => {
		expect(mergeCleanupRules(enBiographyCleanup, deBiographyCleanup)).toEqual({
			pronunciationWords: ['pronunciation', 'Aussprache'],
			parentheticalWords: ['born', 'geboren', 'geb.', 'bürgerlich', 'eigentlich'],
			parentheticalPrefixes: ['*'],
		});
	});

	it('chains the transforms in argument order', () => {
		const merged = mergeCleanupRules(
			{ transform: (text) => `${text}1` },
			{ parentheticalWords: ['x'] },
			{ transform: (text) => `${text}2` },
		);
		expect(merged.transform?.('t', { lang: 'en', title: 'T' })).toBe('t12');
	});

	it('is empty for no rules and leaves its arguments alone', () => {
		expect(mergeCleanupRules()).toEqual({});
		mergeCleanupRules(enBiographyCleanup, { parentheticalWords: ['x'] });
		expect(enBiographyCleanup).toEqual({
			pronunciationWords: ['pronunciation'],
			parentheticalWords: ['born'],
		});
	});

	it('the shipped rule sets carry what the documentation names', () => {
		expect(deBiographyCleanup).toEqual({
			pronunciationWords: ['Aussprache'],
			parentheticalWords: ['geboren', 'geb.', 'bürgerlich', 'eigentlich'],
			parentheticalPrefixes: ['*'],
		});
	});
});

describe('the full chain', () => {
	it('cleans a composite extract', () => {
		const html = [
			'<p><b>Jane Example</b> (<span class="IPA nowrap">/ˈdʒeɪn/</span>; born 4 April 1998), known as',
			'<b>J/E</b> <span class="IPA">[dʒeɪ iː]</span>, is a singer &amp; songwriter from Sampletown.</p>',
			'<h2><span id="Career">Career</span></h2>',
			`<p>${prose(3)}</p>`,
			'<h3>Later years</h3>',
			'<p>She then moved to Exampleville (the capital of Sam...</p>',
		].join('\n');
		expect(cleanBiographyExtract(html, { rules: enBiographyCleanup })).toEqual({
			text: `Jane Example, known as J/E, is a singer & songwriter from Sampletown. ${prose(3)}`,
			truncated: true,
		});
		expect(cleanBiographyExtract(html).text).toBe(
			`Jane Example (born 4 April 1998), known as J/E, is a singer & songwriter from Sampletown. ${prose(3)}`,
		);
	});
});
