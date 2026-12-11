import { describe, expect, it } from 'vitest';
import {
	cleanWikipediaBiographyExtract,
	WIKIPEDIA_DE_BIOGRAPHY_CLEANUP,
	WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
	mergeWikipediaCleanupRules,
	type WikipediaArticle,
} from '../../src/wikipedia/index';
import { prose } from './fixtures';

/** The cleaned text with no sentence trimming in the way. */
function clean(html: string, rules?: Parameters<typeof cleanWikipediaBiographyExtract>[1]): string {
	return cleanWikipediaBiographyExtract(html, { minLengthAfterSentenceTrim: 0, ...rules }).text;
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

	it('matches the class in any letter case and as a hyphenated part', () => {
		expect(clean('<p>Example <span class="ipa">ˈɛɡ</span> plays.</p>')).toBe('Example plays.');
		expect(clean('<p>Example <SPAN CLASS="nowrap Ipa">ˈɛɡ</SPAN> plays.</p>')).toBe('Example plays.');
		expect(clean('<p>Example <span class="ext-IPA">ˈɛɡ</span> plays.</p>')).toBe('Example plays.');
		expect(clean('<p>The <span class="zipalign">tool</span> stays.</p>')).toBe('The tool stays.');
		expect(clean('<p>The <span class="IPAlabel">word</span> stays.</p>')).toBe('The word stays.');
	});

	it('removes the language label of an IPA template with its notation, shell included', () => {
		const html =
			'<p><b>Beispielband</b> (<span class="IPA-label IPA-label-small">German:</span> <span class="IPA nowrap" lang="de-Latn-fonipa">[ˈbaɪ̯ʃpiːl]</span>) is a German band.</p>';
		expect(clean(html)).toBe('Beispielband is a German band.');
		expect(
			clean(html, {
				rules: mergeWikipediaCleanupRules(
					WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
					WIKIPEDIA_DE_BIOGRAPHY_CLEANUP,
				),
			}),
		).toBe('Beispielband is a German band.');
	});

	it('removes a parenthetical that a removed notation emptied', () => {
		// The label is plain text here; only its notation was marked up.
		expect(clean('<p>Beispielband (German: <span class="IPA">[ˈbaɪ̯]</span>) is a band.</p>')).toBe(
			'Beispielband is a band.',
		);
		expect(clean('<p>Beispielband (German: [ˈbaɪ̯ʃpiːl]) is a band.</p>')).toBe('Beispielband is a band.');
		expect(clean('<p>Beispielband (pronounced: /ˈbaɪ̯ʃpiːl/; ) is a band.</p>')).toBe(
			'Beispielband is a band.',
		);
		expect(clean('<p>例 (発音： <span class="IPA">[ɾei]</span>) は日本のバンド。</p>')).toBe(
			'例 は日本のバンド。',
		);
		expect(
			clean('<p>Example (<span class="IPA">a</span>; <span class="IPA">b</span>, ) plays.</p>'),
		).toBe('Example plays.');
	});

	it('keeps a parenthetical that still says something', () => {
		expect(clean('<p>Example (German: <span class="IPA">[ˈbaɪ̯]</span> or so) plays.</p>')).toBe(
			'Example (German: or so) plays.',
		);
		expect(clean('<p>The ratio (3:1) held, they said (!), for years (see: below).</p>')).toBe(
			'The ratio (3:1) held, they said (!), for years (see: below).',
		);
	});

	it('leaves a pronunciation-titled element alone without rules', () => {
		const html = '<p>Example (<i title="English pronunciation respelling">ig-ZAM-pul</i>) is a band.</p>';
		expect(clean(html)).toBe('Example (ig-ZAM-pul) is a band.');
	});

	it('removes a pronunciation-titled <i> or <span> with rules', () => {
		const italic =
			'<p>Example (<i title="English pronunciation respelling">ig-ZAM-pul</i>) is a band.</p>';
		const span = '<p>Beispiel (<span title="Aussprache">BAI-shpeel</span>) ist eine Band.</p>';
		expect(clean(italic, { rules: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP })).toBe('Example is a band.');
		expect(clean(span, { rules: WIKIPEDIA_DE_BIOGRAPHY_CLEANUP })).toBe('Beispiel ist eine Band.');
	});

	it('reads the title of <i> and <span> only', () => {
		const html =
			'<p>Example <b title="English pronunciation">kept</b> <a title="Help:Pronunciation">too</a>.</p>';
		expect(clean(html, { rules: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP })).toBe('Example kept too.');
	});

	it('reads the title attribute, not any attribute', () => {
		const html = '<p>Example <span data-note="pronunciation">kept</span> here.</p>';
		expect(clean(html, { rules: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP })).toBe('Example kept here.');
	});

	it('removes the label a removed notation leaves behind', () => {
		const html =
			'<p>Beispielband (<small>German pronunciation: </small><span class="IPA">[ˈbaɪ̯ʃpiːl]</span>) is a band.</p>';
		expect(clean(html, { rules: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP })).toBe('Beispielband is a band.');
		// A label that ends in a colon with nothing behind it needs no language rule.
		expect(clean(html)).toBe('Beispielband is a band.');
	});
});

describe('markup', () => {
	it('removes headings with their content', () => {
		expect(clean('<p>First part.</p><h2><span id="Career">Career</span></h2><p>Second part.</p>')).toBe(
			'First part. Second part.',
		);
	});

	it('keeps only the list words of an article that is a heading and a list', () => {
		const result = cleanWikipediaBiographyExtract('<h2>Members</h2>\n<ul><li>A</li><li>B</li></ul>');
		expect(result.text).toBe('A B');
	});

	it('puts a space where a heading stood between two runs of text', () => {
		expect(clean('First part<h2>Career</h2>second part.')).toBe('First part second part.');
	});

	it('separates at a line break in every spelling', () => {
		for (const tag of ['<br>', '<br/>', '<br />', '<BR/>', '<br clear="all"/>']) {
			expect(clean(`<p>Example is a singer${tag}from Sampletown.</p>`)).toBe(
				'Example is a singer from Sampletown.',
			);
		}
		expect(clean('<ul><li>One</li><li>Two</li></ul><div/>Three')).toBe('One Two Three');
	});

	it('does not take a tag name that only starts like a block tag for one', () => {
		expect(clean('<p>A <b>bold</b><br/>move, <picture>in</picture>deed.</p>')).toBe(
			'A bold move, indeed.',
		);
	});

	it('strips inline tags without a gap and separates blocks', () => {
		expect(clean('<p><b>The Example Band</b> is <i>very</i> loud.</p><p>It tours.</p>')).toBe(
			'The Example Band is very loud. It tours.',
		);
	});

	it('drops comments', () => {
		expect(clean('<p>Example band.</p><!-- \nreport <b>x</b> -->')).toBe('Example band.');
	});

	it('drops a comment before reading elements, so a tag inside it opens nothing', () => {
		const html =
			'<p>Example is a singer.<!-- <span class="IPA"> --> She is from Sampletown.</p><!-- <h2> --><p>She tours.</p>';
		expect(clean(html)).toBe('Example is a singer. She is from Sampletown. She tours.');
		expect(cleanWikipediaBiographyExtract(html).truncated).toBe(false);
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
		expect(clean(en, { rules: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP })).toBe(
			'Jane Example is a stubborn singer.',
		);
		expect(clean(de, { rules: WIKIPEDIA_DE_BIOGRAPHY_CLEANUP })).toBe('Jana Beispiel ist eine Sängerin.');
	});

	it('removes by prefix only at the start of the parenthetical', () => {
		const html = '<p>Das Album (bewertet mit 4 * von 5) von Jana (* 1990) erschien 2010.</p>';
		expect(clean(html, { rules: WIKIPEDIA_DE_BIOGRAPHY_CLEANUP })).toBe(
			'Das Album (bewertet mit 4 * von 5) von Jana erschien 2010.',
		);
	});

	it('removes a pronunciation label only where the word ends the parenthetical', () => {
		const rules = WIKIPEDIA_EN_BIOGRAPHY_CLEANUP;
		expect(clean('<p>Example (English pronunciation) is a band.</p>', { rules })).toBe(
			'Example is a band.',
		);
		expect(clean('<p>Example (English Pronunciation : ) is a band.</p>', { rules })).toBe(
			'Example is a band.',
		);
		expect(clean('<p>The book (a pronunciation guide for singers) sold well.</p>', { rules })).toBe(
			'The book (a pronunciation guide for singers) sold well.',
		);
	});

	it('matches whole words only', () => {
		const html = '<p>The act (a stubborn newborn duo) plays on.</p>';
		expect(clean(html, { rules: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP })).toBe(
			'The act (a stubborn newborn duo) plays on.',
		);
	});

	it('matches a word case-insensitively and a prefix as written', () => {
		expect(clean('<p>Jane (a BORN singer) sings.</p>', { rules: { parentheticalWords: ['born'] } })).toBe(
			'Jane sings.',
		);
		// "(Born to Shine, 2011)" is a title, "(born 1998)" a clause.
		expect(clean('<p>Jane (Born 1998) sings.</p>', { rules: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP })).toBe(
			'Jane (Born 1998) sings.',
		);
	});

	it('matches a word that ends in a dot', () => {
		const rules = WIKIPEDIA_DE_BIOGRAPHY_CLEANUP;
		expect(clean('<p>Jana Beispiel (geb. 1990) singt.</p>', { rules })).toBe('Jana Beispiel singt.');
		expect(clean('<p>Jana Beispiel (geb.1990) singt.</p>', { rules })).toBe('Jana Beispiel singt.');
		expect(clean('<p>Die Band (angeb. 1990) spielt.</p>', { rules })).toBe(
			'Die Band (angeb. 1990) spielt.',
		);
	});

	it('matches a word with a non-ASCII letter, and not inside a longer word', () => {
		const rules = WIKIPEDIA_DE_BIOGRAPHY_CLEANUP;
		expect(clean('<p>Beispiel (bürgerlich Jana Muster) singt.</p>', { rules })).toBe('Beispiel singt.');
		expect(clean('<p>Beispiel (Bürgerlich Jana Muster) singt.</p>', { rules })).toBe(
			'Beispiel (Bürgerlich Jana Muster) singt.',
		);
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
		expect(clean(html, { rules: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP })).toBe('Jane Example sings.');
	});

	it('applies to the whole text, not only the lead', () => {
		const html =
			'<p>The band formed in 2001.</p><p>Its drummer John Sample (born 1980) left in 2010.</p>';
		expect(clean(html, { rules: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP })).toBe(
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

	// One input per condition of the slash rule: each is kept by that condition alone.
	it('keeps words between spaced slashes: a group needs a phonetic character', () => {
		const text = 'He plays guitar / bass / drums in the band.';
		expect(clean(`<p>${text}</p>`)).toBe(text);
	});

	it('keeps a group that opens inside a word, phonetic letter or not', () => {
		// ʻ (U+02BB) is in the phonetic range; the group would open behind the "u" of "Kaʻu".
		const text = 'The duo Kaʻu/Puʻu/ toured the islands.';
		expect(clean(`<p>${text}</p>`)).toBe(text);
	});

	it('keeps a group that closes into a word', () => {
		const text = 'Songs from /Oʻahu/Maui sessions were released.';
		expect(clean(`<p>${text}</p>`)).toBe(text);
	});

	it('keeps the slashes of a name, a conjunction and a path', () => {
		const text =
			'AC/DC played and/or recorded; see example.org/a/b/c or https://example.org/a/b/c for dates.';
		expect(clean(`<p>${text}</p>`)).toBe(text);
		expect(clean('<p>The path a/b/c stays.</p>')).toBe('The path a/b/c stays.');
	});

	it('removes real notation where all three conditions hold', () => {
		expect(clean('<p>Example (/ˈɛksəmpəl/) is a band.</p>')).toBe('Example is a band.');
		expect(clean('<p>Example, /ˈɛksəmpəl/, is a band.</p>')).toBe('Example, is a band.');
		expect(clean('<p>/ˈɛksəmpəl/ is how AC/DC fans say it.</p>')).toBe('is how AC/DC fans say it.');
		expect(clean('<p>He plays guitar / bass / drums as Example /ˈɛksəmpəl/ live.</p>')).toBe(
			'He plays guitar / bass / drums as Example live.',
		);
	});

	it('does not read a group across a line break', () => {
		expect(clean('Example /ˈɛks\nəmpəl/ plays.')).toBe('Example /ˈɛks əmpəl/ plays.');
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

	it('collapses whitespace and leaves the spacing of the text alone where nothing was removed', () => {
		expect(clean('<p>Example   band\n , loud ; fast : here ( now ) .</p>')).toBe(
			'Example band , loud ; fast : here ( now ) .',
		);
	});

	it('closes the gap in front of punctuation only where something was removed', () => {
		expect(clean('<p>Example <span class="IPA">ˈɛɡ</span>, loud <span class="IPA">ˈɛɡ</span>.</p>')).toBe(
			'Example, loud.',
		);
		expect(clean('<p>Example<!-- note --> ; fast (<span class="IPA">ˈɛɡ</span> now ) .</p>')).toBe(
			'Example; fast (now ) .',
		);
	});
});

describe('ending on a sentence', () => {
	const body = prose(3);

	it('cuts a text the API truncated back to its last sentence', () => {
		const result = cleanWikipediaBiographyExtract(`<p>${body} The band then went on to rec...</p>`);
		expect(result).toEqual({ text: body, truncated: true });
	});

	it('knows the single-character marker too', () => {
		expect(cleanWikipediaBiographyExtract(`<p>${body} The band then went…</p>`)).toEqual({
			text: body,
			truncated: true,
		});
	});

	it('reports a marker behind a complete sentence without cutting', () => {
		expect(cleanWikipediaBiographyExtract(`<p>${body}...</p>`)).toEqual({ text: body, truncated: true });
	});

	it('leaves a complete text alone', () => {
		expect(cleanWikipediaBiographyExtract(`<p>${body}</p>`)).toEqual({ text: body, truncated: false });
		expect(cleanWikipediaBiographyExtract('<p>She asked: "Why not?"</p>')).toEqual({
			text: 'She asked: "Why not?"',
			truncated: false,
		});
	});

	it('keeps the text uncut when the cut would leave too little', () => {
		const short = 'A short sentence here. And then a tail without an end';
		expect(cleanWikipediaBiographyExtract(`<p>${short}...</p>`)).toEqual({
			text: short,
			truncated: true,
		});
		expect(
			cleanWikipediaBiographyExtract(`<p>${short}...</p>`, { minLengthAfterSentenceTrim: 10 }),
		).toEqual({
			text: 'A short sentence here.',
			truncated: true,
		});
	});

	it('cuts when exactly the minimum remains', () => {
		const sentence = 'Twenty characters ok.';
		expect(sentence).toHaveLength(21);
		const html = `<p>${sentence} and a tail</p>`;
		expect(cleanWikipediaBiographyExtract(html, { minLengthAfterSentenceTrim: 21 }).text).toBe(sentence);
		expect(cleanWikipediaBiographyExtract(html, { minLengthAfterSentenceTrim: 22 }).text).toBe(
			`${sentence} and a tail`,
		);
	});

	it('returns a text without any sentence end uncut', () => {
		expect(
			cleanWikipediaBiographyExtract('<p>No end in sight here</p>', { minLengthAfterSentenceTrim: 0 }),
		).toEqual({
			text: 'No end in sight here',
			truncated: false,
		});
		expect(
			cleanWikipediaBiographyExtract('<p>No end in sight here...</p>', {
				minLengthAfterSentenceTrim: 0,
			}),
		).toEqual({ text: 'No end in sight here', truncated: true });
	});

	it('drops a trailing unclosed parenthetical before judging the end', () => {
		// The abbreviation dot would otherwise pass for the end of a sentence.
		const result = cleanWikipediaBiographyExtract(
			`<p>${body} It signed to the label Sample Records (engl.</p>`,
		);
		expect(result).toEqual({ text: body, truncated: true });
	});

	it('reports the cut of an unclosed parenthetical when nothing else was cut', () => {
		expect(cleanWikipediaBiographyExtract(`<p>${body} (see also</p>`)).toEqual({
			text: body,
			truncated: true,
		});
	});

	it('drops from the first of two parentheticals that both stay open', () => {
		const html = `<p>${body} It signed to Sample Records (a label (engl.</p>`;
		expect(cleanWikipediaBiographyExtract(html)).toEqual({ text: body, truncated: true });
		// With the sentence trim out of the way: the outer one is gone too.
		expect(cleanWikipediaBiographyExtract(html, { minLengthAfterSentenceTrim: 10_000 })).toEqual({
			text: `${body} It signed to Sample Records`,
			truncated: true,
		});
	});

	describe('an unmatched "(" that is not at the end', () => {
		const tail = prose(3);

		it('keeps the text behind an emoticon when pairs follow', () => {
			const text = `Example is a singer :-( who wrote a hit (in 1990) and toured (in 1991). ${tail}`;
			expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`)).toEqual({
				// Nothing was removed: the text comes back as written.
				text,
				truncated: false,
			});
		});

		it('keeps the text behind a "(" inside a quoted title', () => {
			const text = `Example released "Smile:(" in 2001 (her debut). ${tail} She lives in Sampletown.`;
			expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`)).toEqual({ text, truncated: false });
		});

		it('keeps a parenthetical that lost its close but is followed by a closed one', () => {
			const text = `Example is a singer (from Sampletown. She wrote a hit (in 2010). ${tail}`;
			expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`)).toEqual({ text, truncated: false });
		});

		it('keeps an open parenthetical that holds a closed pair, and trims at the sentence', () => {
			const text = `${tail} It signed to Sample Records (a label (founded 1990) from`;
			expect(cleanWikipediaBiographyExtract(`<p>${text}...</p>`)).toEqual({
				text: tail,
				truncated: true,
			});
			// Uncut where the trim is not allowed: the "(" is not what ends the text.
			expect(
				cleanWikipediaBiographyExtract(`<p>${text}</p>`, { minLengthAfterSentenceTrim: 10_000 }).text,
			).toBe(text);
		});

		it('keeps everything when the bracket whose partner is missing comes first of many', () => {
			const text = `(Example is a band. It played (loud) and (fast) in 2001 (and 2002). ${tail}`;
			expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`)).toEqual({ text, truncated: false });
		});

		it('is not misled by a ")" without a partner', () => {
			const text = `The band played a) rock, b) pop and c) folk. ${tail}`;
			expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`)).toEqual({ text, truncated: false });
			// The open parenthetical behind the last ")" is still dropped.
			expect(cleanWikipediaBiographyExtract(`<p>${text} It signed (engl.</p>`)).toEqual({
				text,
				truncated: true,
			});
		});

		it('leaves a text that ends on a closed parenthetical alone', () => {
			const text = `${tail} (See also the tour.)`;
			expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`)).toEqual({ text, truncated: false });
		});
	});

	it('takes closing quotes and brackets behind the terminator for the end of a sentence', () => {
		for (const ending of [
			'"a triumph."',
			'“a triumph.”',
			'«a triumph.»',
			"'a triumph.'",
			'(a triumph.)',
			'[a triumph!]',
		]) {
			const text = `${body} Critics called the record ${ending}`;
			expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`)).toEqual({ text, truncated: false });
		}
		// A closing mark behind an unfinished sentence finishes nothing.
		expect(
			cleanWikipediaBiographyExtract(`<p>${body} Critics called the record "a triumph"</p>`),
		).toEqual({
			text: body,
			truncated: true,
		});
	});

	it('keeps the last sentence in front of the single-character marker', () => {
		expect(cleanWikipediaBiographyExtract(`<p>${body}</p>…`)).toEqual({ text: body, truncated: true });
		expect(cleanWikipediaBiographyExtract(`<p>${body}… </p>`)).toEqual({ text: body, truncated: true });
	});

	describe('the default minimum a cut must leave', () => {
		/** One sentence of exactly `length` characters. */
		const sentence = (length: number) => `A${'a'.repeat(length - 2)}.`;
		const tail = ' And then a tail without an end';

		it('is 122 characters: a cut that leaves 121 is not made', () => {
			const kept = sentence(121);
			expect(cleanWikipediaBiographyExtract(`<p>${kept}${tail}</p>`)).toEqual({
				text: `${kept}${tail}`,
				truncated: false,
			});
			expect(cleanWikipediaBiographyExtract(`<p>${kept}${tail}...</p>`)).toEqual({
				text: `${kept}${tail}`,
				truncated: true,
			});
		});

		it('a cut that leaves exactly 122 is made', () => {
			const kept = sentence(122);
			expect(cleanWikipediaBiographyExtract(`<p>${kept}${tail}</p>`)).toEqual({
				text: kept,
				truncated: true,
			});
			expect(cleanWikipediaBiographyExtract(`<p>${sentence(123)}${tail}</p>`).text).toHaveLength(123);
		});

		it('counts the kept text, not the position of the terminator', () => {
			// Two sentences of 61 characters and the joining space: 123 kept.
			const two = `${sentence(61)} ${sentence(61)}`;
			expect(cleanWikipediaBiographyExtract(`<p>${two}${tail}</p>`).text).toBe(two);
			const short = `${sentence(60)} ${sentence(60)}`;
			expect(short).toHaveLength(121);
			expect(cleanWikipediaBiographyExtract(`<p>${short}${tail}</p>`).text).toBe(`${short}${tail}`);
		});
	});

	it('does not take a dot inside a number or a name for a sentence end', () => {
		const result = cleanWikipediaBiographyExtract(
			'<p>Released in 2001. Version 3.5 of example.org sold</p>',
			{
				minLengthAfterSentenceTrim: 0,
			},
		);
		expect(result.text).toBe('Released in 2001.');
	});

	it('accepts ! and ? by default and only the given terminators otherwise', () => {
		const html = '<p>What a show! Was it loud? It was. And then the tail</p>';
		expect(cleanWikipediaBiographyExtract(html, { minLengthAfterSentenceTrim: 0 }).text).toBe(
			'What a show! Was it loud? It was.',
		);
		const exclaimed = '<p>It was loud. What a show! And then the tail</p>';
		expect(cleanWikipediaBiographyExtract(exclaimed, { minLengthAfterSentenceTrim: 0 }).text).toBe(
			'It was loud. What a show!',
		);
		expect(
			cleanWikipediaBiographyExtract(exclaimed, {
				minLengthAfterSentenceTrim: 0,
				sentenceTerminators: ['.'],
			}).text,
		).toBe('It was loud.');
	});

	it('cuts at a terminator that takes no space', () => {
		const html = '<p>サンプルは日本のバンドである。二千一年に結成された。その後も活動を続けて</p>';
		expect(cleanWikipediaBiographyExtract(html, { minLengthAfterSentenceTrim: 0 })).toEqual({
			text: 'サンプルは日本のバンドである。二千一年に結成された。',
			truncated: true,
		});
	});
});

describe('transform', () => {
	it('runs last, on the finished text, and receives the article', () => {
		const seen: { text: string; article: WikipediaArticle }[] = [];
		const article = { language: 'en', title: 'The Example Band' };
		const result = cleanWikipediaBiographyExtract(
			'<p><b>Example</b> (born 1990) plays. And then the tail...</p>',
			{
				minLengthAfterSentenceTrim: 0,
				article,
				rules: mergeWikipediaCleanupRules(WIKIPEDIA_EN_BIOGRAPHY_CLEANUP, {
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

describe('mergeWikipediaCleanupRules', () => {
	it('concatenates the lists', () => {
		expect(
			mergeWikipediaCleanupRules(WIKIPEDIA_EN_BIOGRAPHY_CLEANUP, WIKIPEDIA_DE_BIOGRAPHY_CLEANUP),
		).toEqual({
			pronunciationWords: ['pronunciation', 'Aussprache'],
			parentheticalPrefixes: ['born', '*', 'geboren', 'geb.', 'bürgerlich'],
		});
	});

	it('chains the transforms in argument order', () => {
		const merged = mergeWikipediaCleanupRules(
			{ transform: (text) => `${text}1` },
			{ parentheticalWords: ['x'] },
			{ transform: (text) => `${text}2` },
		);
		expect(merged.transform?.('t', { language: 'en', title: 'T' })).toBe('t12');
	});

	it('is empty for no rules and leaves its arguments alone', () => {
		expect(mergeWikipediaCleanupRules()).toEqual({});
		mergeWikipediaCleanupRules(WIKIPEDIA_EN_BIOGRAPHY_CLEANUP, { parentheticalWords: ['x'] });
		expect(WIKIPEDIA_EN_BIOGRAPHY_CLEANUP).toEqual({
			pronunciationWords: ['pronunciation'],
			parentheticalPrefixes: ['born'],
		});
	});

	it('the shipped rule sets carry what the documentation names', () => {
		expect(WIKIPEDIA_DE_BIOGRAPHY_CLEANUP).toEqual({
			pronunciationWords: ['Aussprache'],
			parentheticalPrefixes: ['*', 'geboren', 'geb.', 'bürgerlich'],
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
		expect(cleanWikipediaBiographyExtract(html, { rules: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP })).toEqual({
			text: `Jane Example, known as J/E, is a singer & songwriter from Sampletown. ${prose(3)}`,
			truncated: true,
		});
		expect(cleanWikipediaBiographyExtract(html).text).toBe(
			`Jane Example (born 4 April 1998), known as J/E, is a singer & songwriter from Sampletown. ${prose(3)}`,
		);
	});
});

describe('real text is never rewritten', () => {
	const en =
		'The band .38 Special covered "...And Justice for All" in 1988 (on tour) and/or live; see example.org/a/b.';
	const de =
		'Die Band (eigentlich als Scherz gedachte Single) spielte 1990 in Köln; später (bürgerliche Küche, 2001) folgte ein Album.';
	const fr = 'Il est né à Paris : la ville lumière ; il chante « Non, rien » depuis 1990 !';
	const ja = 'サンプル（英語: Sample）は、日本のロックバンド。1990年に結成された。';
	const ar = 'فرقة مثال [ʿAbd] من القاهرة؟ نعم، تأسست عام 1990.';
	const haw = 'Ka hui /Hawaiʻi/ mai Oʻahu [ʻōlelo Hawaiʻi] i hoʻokumu ʻia i 1990.';
	const all = mergeWikipediaCleanupRules(WIKIPEDIA_EN_BIOGRAPHY_CLEANUP, WIKIPEDIA_DE_BIOGRAPHY_CLEANUP);

	it.each([
		['English', en],
		['German', de],
		['French', fr],
		['Japanese', ja],
		['Arabic', ar],
		['Hawaiian', haw],
	])('keeps a %s text as written, with and without the shipped rules', (_language, text) => {
		expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`)).toEqual({ text, truncated: false });
		expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`, { rules: all })).toEqual({
			text,
			truncated: false,
		});
	});

	it('keeps the space in front of punctuation that is part of the text', () => {
		for (const text of [
			'The band .38 Special released the album ...And Justice for All in 1988.',
			'She wrote it in .NET and used a :) smiley.',
			'Il est né à Paris : la ville lumière ; il chante.',
		]) {
			expect(clean(`<p>${text}</p>`)).toBe(text);
		}
	});

	it('closes the gap of a removal and keeps the French spacing behind it', () => {
		expect(
			clean('<p>Édith Exemple <span class="IPA">[edit]</span> est née à Paris : elle chante.</p>'),
		).toBe('Édith Exemple est née à Paris : elle chante.');
	});

	it('takes the letter apostrophes of Hawaiian, Arabic and Cyrillic transliteration for text', () => {
		for (const text of [
			'He said [of Hawaiʻi] that it was home.',
			'The singer ʿAbd [ʿAbd al-Halim] sang.',
			'The duo /Hawaiʻi/ formed in 1990.',
			'The poet [Igorʹ Example] wrote.',
			'The word [Qurʾān] is written.',
		]) {
			expect(clean(`<p>${text}</p>`)).toBe(text);
		}
		// IPA letters and the stress and length marks still make notation.
		expect(clean('<p>Example [ɛɡ] and /ˈx/ and [aː] plays.</p>')).toBe('Example and and plays.');
	});

	it('drops characters that are not text: controls, lone surrogates, the internal mark', () => {
		const notText = String.fromCharCode(0xd800, 0xfdd0, 0x07);
		expect(clean(`<p>Odd&#1; text${notText} here now.</p>`)).toBe('Odd text here now.');
		expect(clean('<p>Fans 🎸 cheered.</p>')).toBe('Fans 🎸 cheered.');
	});

	it('reads the class attribute, not a class= inside another attribute', () => {
		expect(clean('<p>Example <span title="has class=IPA inside">kept</span> here.</p>')).toBe(
			'Example kept here.',
		);
		expect(clean("<p>Example <span data-x='1' class='IPA'>ˈɛɡ</span> here.</p>")).toBe('Example here.');
	});
});

describe('an unclosed "(" that the API did not cut', () => {
	it('keeps the whole of a complete text', () => {
		for (const text of [
			'Foo is a band (formed 1990. They released X in 1991. They toured Europe in 1992 and split.',
			'Foo had a hit :-( in 1990. They released X in 1991. They toured Europe.',
		]) {
			expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`)).toEqual({ text, truncated: false });
		}
	});

	it('keeps a stray "(" far from the end of a cut text and trims at the sentence', () => {
		const head = `Foo had a hit :-( in 1990. ${prose(8)}`;
		expect(cleanWikipediaBiographyExtract(`<p>${head} And then she went on to...</p>`)).toEqual({
			text: head,
			truncated: true,
		});
	});

	it('drops a cut-off parenthetical near the end of a cut text, sentence ends inside included', () => {
		const body = prose(3);
		expect(
			cleanWikipediaBiographyExtract(`<p>${body} Jana Beispiel (* 4. April 1998 in Musterst...</p>`),
		).toEqual({ text: body, truncated: true });
	});
});

describe('prefix rules', () => {
	const en = WIKIPEDIA_EN_BIOGRAPHY_CLEANUP;
	const de = WIKIPEDIA_DE_BIOGRAPHY_CLEANUP;

	it('keep a parenthetical that only contains the word, or starts with it capitalised', () => {
		expect(
			clean(
				'<p>Jane Example (born March 28, 1986) released her second album (Born to Shine, 2011) to acclaim.</p>',
				{
					rules: en,
				},
			),
		).toBe('Jane Example released her second album (Born to Shine, 2011) to acclaim.');
		expect(
			clean('<p>Die Single (eigentlich als Scherz gedacht) und Y (im Jahr 1990) sind da.</p>', {
				rules: de,
			}),
		).toBe('Die Single (eigentlich als Scherz gedacht) und Y (im Jahr 1990) sind da.');
		expect(clean('<p>The song (a reborn hit; first born in 1990) sold.</p>', { rules: en })).toBe(
			'The song (a reborn hit; first born in 1990) sold.',
		);
	});

	it('remove a clause that opens one of the `;` parts, the name part with it', () => {
		expect(clean('<p>Jane Example (Jane Doe; born 4 April 1998) sings.</p>', { rules: en })).toBe(
			'Jane Example sings.',
		);
		expect(
			clean('<p>Beispiel (<span class="IPA">ˈbaɪ̯</span>; * 1971; bürgerlich Max Muster) singt.</p>', {
				rules: de,
			}),
		).toBe('Beispiel singt.');
	});

	it('match a whole word only', () => {
		expect(
			clean('<p>Die Halle (gebaut 1990) steht.</p>', { rules: { parentheticalPrefixes: ['geb'] } }),
		).toBe('Die Halle (gebaut 1990) steht.');
		expect(
			clean('<p>Die Halle (geb 1990) steht.</p>', { rules: { parentheticalPrefixes: ['geb'] } }),
		).toBe('Die Halle steht.');
	});

	it('match a text and a rule written in different Unicode normal forms', () => {
		const decomposed = 'Beispiel (bu\u0308rgerlich Jana Muster) singt.';
		expect(clean(`<p>${decomposed}</p>`, { rules: de })).toBe('Beispiel singt.');
		expect(
			clean('<p>Beispiel (bürgerlich Jana) singt.</p>', {
				rules: { parentheticalPrefixes: ['bu\u0308rgerlich'] },
			}),
		).toBe('Beispiel singt.');
	});

	it('refuse a rule list that is not an array', () => {
		expect(() => clean('<p>x (b) y.</p>', { rules: { parentheticalWords: 'born' as never } })).toThrow(
			TypeError,
		);
		expect(() => clean('<p>x.</p>', { rules: { parentheticalPrefixes: '*' as never } })).toThrow(
			TypeError,
		);
		expect(() => mergeWikipediaCleanupRules({ pronunciationWords: 'born' as never })).toThrow(TypeError);
		expect(() =>
			cleanWikipediaBiographyExtract('<p>x.</p>', { sentenceTerminators: '.!' as never }),
		).toThrow(TypeError);
		expect(() => cleanWikipediaBiographyExtract('<p>x.</p>', { closingMarks: '"' as never })).toThrow(
			TypeError,
		);
	});
});

describe('scripts beyond Latin', () => {
	it('removes the shell of a notation inside fullwidth parentheses', () => {
		expect(clean('<p>例子（英語：<span class="IPA">ɾei</span>）是台灣歌手。</p>')).toBe(
			'例子是台灣歌手。',
		);
		expect(clean('<p>例子（英語：<span class="IPA">ɾei</span>，1979年1月18日—），台灣歌手。</p>')).toBe(
			'例子（1979年1月18日—），台灣歌手。',
		);
		expect(clean('<p>Example (German: <span class="IPA">ɾei</span>; born 1990) plays.</p>')).toBe(
			'Example (born 1990) plays.',
		);
		expect(clean('<p>Example (born 1990; German: <span class="IPA">ɾei</span>) plays.</p>')).toBe(
			'Example (born 1990) plays.',
		);
	});

	it('ends a sentence on the default terminators of other scripts', () => {
		for (const [text, kept] of [
			['पहला वाक्य। दूसरा वाक्य और फिर', 'पहला वाक्य।'],
			['هل هو مغنٍ؟ نعم، وهو أيضا', 'هل هو مغنٍ؟'],
			['یہ ایک بینڈ ہے۔ اور پھر', 'یہ ایک بینڈ ہے۔'],
			['すごい！それから', 'すごい！'],
			['本当？それから', '本当？'],
		]) {
			expect(
				cleanWikipediaBiographyExtract(`<p>${text}</p>`, { minLengthAfterSentenceTrim: 0 }).text,
			).toBe(kept);
		}
	});

	it('matches a rule word as a whole word next to letters without case', () => {
		expect(clean('<p>זמרת (נולדה 1990) שרה.</p>', { rules: { parentheticalWords: ['נולד'] } })).toBe(
			'זמרת (נולדה 1990) שרה.',
		);
		expect(clean('<p>가수 (출생지 서울) 노래.</p>', { rules: { parentheticalWords: ['출생'] } })).toBe(
			'가수 (출생지 서울) 노래.',
		);
		expect(clean('<p>가수 (1990년 출생) 노래.</p>', { rules: { parentheticalWords: ['출생'] } })).toBe(
			'가수 노래.',
		);
	});
});

describe('the sentence end behind closing marks', () => {
	it('cuts behind a quotation that ends a sentence', () => {
		const body = prose(3);
		expect(
			cleanWikipediaBiographyExtract(`<p>${body} He said "Go." Then he left and never came ba...</p>`),
		).toEqual({ text: `${body} He said "Go."`, truncated: true });
	});
});

describe('markup deletion rules', () => {
	it('removes every heading level', () => {
		for (const level of [1, 4, 5, 6]) {
			expect(clean(`<p>First part.</p><h${level}>Career</h${level}><p>Second part.</p>`)).toBe(
				'First part. Second part.',
			);
		}
	});

	it('takes an underscore-separated IPA class for a pronunciation aid', () => {
		expect(clean('<p>Example <span class="IPA_label">German:</span> plays.</p>')).toBe('Example plays.');
	});

	it('removes nothing for a self-closed pronunciation element or heading', () => {
		expect(clean('<p>Example <span class="IPA"/> plays rock.</p>')).toBe('Example plays rock.');
		expect(clean('<p>Example <h2/> plays rock.</p>')).toBe('Example plays rock.');
	});

	it('does not count a self-closed element of the same name as a level', () => {
		expect(clean('<p>Example <span class="IPA">ˈɛɡ <span/> zæm</span> plays rock.</p>')).toBe(
			'Example plays rock.',
		);
	});

	it('decodes entities in a title attribute before matching it', () => {
		const html = '<p>Example (<i title="English&#32;pronunciation">ig-ZAM</i>) plays.</p>';
		expect(clean(html, { rules: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP })).toBe('Example plays.');
	});
});
