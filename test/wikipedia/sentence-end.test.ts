import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/core/index';
import { cleanWikipediaBiographyExtract, createWikipediaClient } from '../../src/wikipedia/index';
import { EN, extractAnswer, fakeWikimedia, prose } from './fixtures';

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

describe('the sentence end behind closing marks', () => {
	it('cuts behind a quotation that ends a sentence', () => {
		const body = prose(3);
		expect(
			cleanWikipediaBiographyExtract(`<p>${body} He said "Go." Then he left and never came ba...</p>`),
		).toEqual({ text: `${body} He said "Go."`, truncated: true });
	});
});

describe('biography.closingMarks', () => {
	const body = prose(3);

	it('looks past the default marks, and past the configured ones instead when given', () => {
		const quoted = `${body} Critics called the record 「a triumph.」`;
		// Not a default mark: the text is cut back to the sentence before.
		expect(cleanWikipediaBiographyExtract(`<p>${quoted}</p>`)).toEqual({ text: body, truncated: true });
		expect(cleanWikipediaBiographyExtract(`<p>${quoted}</p>`, { closingMarks: ['」'] })).toEqual({
			text: quoted,
			truncated: false,
		});
		// The configured list replaces the default one.
		const plain = `${body} Critics called the record "a triumph."`;
		expect(cleanWikipediaBiographyExtract(`<p>${plain}</p>`)).toEqual({ text: plain, truncated: false });
		expect(cleanWikipediaBiographyExtract(`<p>${plain}</p>`, { closingMarks: ['」'] })).toEqual({
			text: body,
			truncated: true,
		});
	});

	it('takes a run of marks and marks of more than one character', () => {
		const text = `${body} They sang ("la la.")''`;
		expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`, { closingMarks: ["''", '"', ')'] })).toEqual({
			text,
			truncated: false,
		});
	});

	it('an empty list judges the text on its very last character', () => {
		const text = `${body} Critics called the record "a triumph."`;
		expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`, { closingMarks: [] })).toEqual({
			text: body,
			truncated: true,
		});
	});

	it('is a client option that getBiography applies', async () => {
		const html = `<p>${body} Critics called the record 「a triumph.」</p>`;
		const wikimedia = fakeWikimedia({ action: () => extractAnswer({ title: EN.title, html }) });
		const standard = createWikipediaClient({ wikimedia: wikimedia.client });
		const configured = createWikipediaClient({
			wikimedia: wikimedia.client,
			biography: { closingMarks: ['」'] },
		});
		expect((await standard.getBiography(EN))?.text).toBe(body);
		expect((await configured.getBiography(EN))?.text).toBe(
			`${body} Critics called the record 「a triumph.」`,
		);
	});

	it.each([['x', ''], 'x', [1]])('refuses %j with ConfigError', (value) => {
		const wikimedia = fakeWikimedia();
		expect(() =>
			createWikipediaClient({
				wikimedia: wikimedia.client,
				biography: { closingMarks: value as never },
			}),
		).toThrow(ConfigError);
	});
});
