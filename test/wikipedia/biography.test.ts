import { describe, expect, it, vi } from 'vitest';
import {
	HttpError,
	ParseError,
	createMemoryCache,
	isParseError,
	type Cache,
	type CacheWrapOptions,
} from '../../src/core/index';
import { WikimediaApiError } from '../../src/wikimedia/index';
import {
	WIKIPEDIA_TEXT_LICENSE,
	createWikipediaClient,
	WIKIPEDIA_DE_BIOGRAPHY_CLEANUP,
	WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
	mergeWikipediaCleanupRules,
} from '../../src/wikipedia/index';
import { deferred, flush } from '../core/helpers';
import {
	extractAnswer,
	fakeWikimedia,
	paragraphs,
	prose,
	recordingCache,
	rejectionOf,
	type ActionCall,
} from './fixtures';

const LONG = prose(4);
const SHORT = 'The Example Band is a rock band from Sampletown.';
const SHORTER = 'Beispielband ist eine Band aus Musterstadt.';
const LONG_DE = prose(3, 'Platte');

/** Answers by host from a table of extract HTML; `null` is a missing page. */
function byHost(table: Record<string, string | null>): (call: ActionCall) => unknown {
	return (call) => {
		const html = table[call.host];
		if (html === undefined) throw new Error(`unexpected host ${call.host}`);
		const title = call.params.titles ?? '';
		return html === null ? extractAnswer({ title, missing: true }) : extractAnswer({ title, html });
	};
}

describe('getBiography: one article', () => {
	it('returns the text with everything an attribution needs', async () => {
		const wikimedia = fakeWikimedia({
			action: () =>
				extractAnswer({
					title: 'The Example Band',
					redirectedFrom: 'Example Band',
					html: paragraphs(`<b>The Example Band</b> is loud. ${LONG}`),
				}),
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client });

		const biography = await wikipedia.getBiography({ language: 'en', title: 'Example_Band' });

		expect(biography).toEqual({
			text: `The Example Band is loud. ${LONG}`,
			language: 'en',
			title: 'The Example Band',
			requestedTitle: 'Example_Band',
			attribution: {
				source: 'Wikipedia',
				articleUrl: 'https://en.wikipedia.org/wiki/The_Example_Band',
				license: {
					id: 'CC-BY-SA-4.0',
					name: WIKIPEDIA_TEXT_LICENSE.name,
					url: WIKIPEDIA_TEXT_LICENSE.url,
				},
				modified: true,
				truncated: false,
			},
		});
		expect(biography?.attribution.license).toBe(WIKIPEDIA_TEXT_LICENSE);
		expect(WIKIPEDIA_TEXT_LICENSE.url).toBe('https://creativecommons.org/licenses/by-sa/4.0/');
	});

	it('reports a text the API cut as truncated', async () => {
		const wikimedia = fakeWikimedia({
			action: () =>
				extractAnswer({ title: 'T', html: paragraphs(`${LONG} And then the band went on to...`) }),
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client });
		const biography = await wikipedia.getBiography({ language: 'en', title: 'T' });
		expect(biography?.text).toBe(LONG);
		expect(biography?.attribution.truncated).toBe(true);
	});

	it('sends exactly the documented request', async () => {
		const wikimedia = fakeWikimedia({
			action: () => extractAnswer({ title: 'T', html: paragraphs(LONG) }),
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client });

		await wikipedia.getBiography(
			{ language: 'zh-min-nan', title: ' The_Example Band ' },
			{ priority: 'high' },
		);

		expect(wikimedia.actions).toEqual([
			{
				host: 'zh-min-nan.wikipedia.org',
				params: {
					action: 'query',
					prop: 'extracts|pageprops',
					ppprop: 'disambiguation',
					exchars: '1200',
					redirects: '1',
					titles: 'The Example Band',
					formatversion: '2',
				},
				options: { priority: 'high', ticket: { kind: 'queue-ticket' } },
			},
		]);
		expect(wikimedia.json).toEqual([]);
	});

	it('adds exintro for introOnly and sends the configured length', async () => {
		const wikimedia = fakeWikimedia({
			action: () => extractAnswer({ title: 'T', html: paragraphs(LONG) }),
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			biography: { introOnly: true, maxChars: 600 },
		});
		await wikipedia.getBiography({ language: 'en', title: 'T' });
		expect(wikimedia.actions[0]?.params).toMatchObject({ exintro: '1', exchars: '600' });
	});

	it('reports a lead-only text as truncated, cut or not', async () => {
		const wikimedia = fakeWikimedia({
			action: () => extractAnswer({ title: 'T', html: paragraphs(LONG) }),
		});
		const whole = createWikipediaClient({ wikimedia: wikimedia.client });
		const lead = createWikipediaClient({ wikimedia: wikimedia.client, biography: { introOnly: true } });
		expect((await whole.getBiography({ language: 'en', title: 'T' }))?.attribution.truncated).toBe(false);
		expect((await lead.getBiography({ language: 'en', title: 'T' }))?.attribution).toMatchObject({
			modified: true,
			truncated: true,
		});
	});

	it('passes each priority to the gate as given', async () => {
		const wikimedia = fakeWikimedia({
			action: () => extractAnswer({ title: 'T', html: paragraphs(LONG) }),
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache: false });
		for (const priority of ['high', 'normal', 'low'] as const) {
			await wikipedia.getBiography({ language: 'en', title: 'T' }, { priority });
		}
		await wikipedia.getBiography({ language: 'en', title: 'T' });
		expect(wikimedia.actions.map((call) => call.options?.priority)).toEqual([
			'high',
			'normal',
			'low',
			undefined,
		]);
	});

	it('rejects with TypeError for an invalid language or title, before any request', async () => {
		const wikimedia = fakeWikimedia();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, languages: ['en', 'de'] });
		expect(await rejectionOf(wikipedia.getBiography({ language: 'EN', title: 'T' }))).toBeInstanceOf(
			TypeError,
		);
		expect(await rejectionOf(wikipedia.getBiography({ language: 'en', title: 'a|b' }))).toBeInstanceOf(
			TypeError,
		);
		expect(await rejectionOf(wikipedia.getBiography({ titles: { en: 'Fine', de: '' } }))).toBeInstanceOf(
			TypeError,
		);
		expect(
			await rejectionOf(wikipedia.getBiography({ titles: { en: 'Fine' }, languages: ['en', 'de_DE'] })),
		).toBeInstanceOf(TypeError);
		expect(wikimedia.actions).toEqual([]);
	});
});

describe('getBiography: the language walk', () => {
	function clientFor(table: Record<string, string | null>, languages = ['en', 'de']) {
		const wikimedia = fakeWikimedia({ action: byHost(table) });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, languages });
		return { wikimedia, wikipedia };
	}
	const hosts = (calls: ActionCall[]) => calls.map((call) => call.host);

	it('stops at the first language that is long enough', async () => {
		const { wikimedia, wikipedia } = clientFor({
			'en.wikipedia.org': paragraphs(LONG),
			'de.wikipedia.org': paragraphs(LONG_DE),
		});
		const biography = await wikipedia.getBiography({ titles: { en: 'A', de: 'B' } });
		expect(biography?.language).toBe('en');
		expect(hosts(wikimedia.actions)).toEqual(['en.wikipedia.org']);
	});

	it('prefers a longer second language over a short first one', async () => {
		const { wikimedia, wikipedia } = clientFor({
			'en.wikipedia.org': paragraphs(SHORT),
			'de.wikipedia.org': paragraphs(LONG_DE),
		});
		const biography = await wikipedia.getBiography({ titles: { en: 'A', de: 'B' } });
		expect(biography).toMatchObject({ language: 'de', title: 'B', text: LONG_DE });
		expect(biography?.attribution.articleUrl).toBe('https://de.wikipedia.org/wiki/B');
		expect(hosts(wikimedia.actions)).toEqual(['en.wikipedia.org', 'de.wikipedia.org']);
	});

	it('keeps a short first language when the second is shorter still', async () => {
		const { wikipedia } = clientFor({
			'en.wikipedia.org': paragraphs(SHORT),
			'de.wikipedia.org': paragraphs(SHORTER),
		});
		expect(await wikipedia.getBiography({ titles: { en: 'A', de: 'B' } })).toMatchObject({
			language: 'en',
			text: SHORT,
		});
	});

	it('keeps the earlier language on equal length', async () => {
		const { wikipedia } = clientFor({
			'en.wikipedia.org': paragraphs(SHORT),
			'de.wikipedia.org': paragraphs(SHORT.replace('rock', 'folk')),
		});
		expect((await wikipedia.getBiography({ titles: { en: 'A', de: 'B' } }))?.language).toBe('en');
	});

	it('moves on when the first language has no article', async () => {
		const { wikipedia } = clientFor({
			'en.wikipedia.org': null,
			'de.wikipedia.org': paragraphs(SHORTER),
		});
		expect(await wikipedia.getBiography({ titles: { en: 'A', de: 'B' } })).toMatchObject({
			language: 'de',
			text: SHORTER,
		});
	});

	it('skips a language without a title', async () => {
		const { wikimedia, wikipedia } = clientFor({ 'de.wikipedia.org': paragraphs(LONG_DE) });
		expect((await wikipedia.getBiography({ titles: { de: 'B' } }))?.language).toBe('de');
		expect(hosts(wikimedia.actions)).toEqual(['de.wikipedia.org']);
	});

	it('never reads a title outside the preference list', async () => {
		const { wikimedia, wikipedia } = clientFor({ 'en.wikipedia.org': null });
		expect(await wikipedia.getBiography({ titles: { en: 'A', fr: 'C', constructor: 'D' } })).toBeNull();
		expect(hosts(wikimedia.actions)).toEqual(['en.wikipedia.org']);
	});

	it('resolves null without a request when no preferred language has a title', async () => {
		const { wikimedia, wikipedia } = clientFor({});
		expect(await wikipedia.getBiography({ titles: { fr: 'C' } })).toBeNull();
		expect(wikimedia.actions).toEqual([]);
	});

	it('lets the call override the configured order', async () => {
		const { wikimedia, wikipedia } = clientFor({
			'en.wikipedia.org': paragraphs(LONG),
			'fr.wikipedia.org': paragraphs(LONG),
		});
		const biography = await wikipedia.getBiography({
			titles: { en: 'A', fr: 'C' },
			languages: ['fr', 'fr', 'en'],
		});
		expect(biography?.language).toBe('fr');
		expect(hosts(wikimedia.actions)).toEqual(['fr.wikipedia.org']);
	});

	it('defaults to English alone', async () => {
		const wikimedia = fakeWikimedia({ action: byHost({ 'en.wikipedia.org': null }) });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client });
		expect(await wikipedia.getBiography({ titles: { en: 'A', de: 'B' } })).toBeNull();
		expect(hosts(wikimedia.actions)).toEqual(['en.wikipedia.org']);
	});

	it('reads only the own entries of `titles`', async () => {
		const wikimedia = fakeWikimedia();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client });
		// A well-formed language code that every object inherits a property for.
		expect(await wikipedia.getBiography({ titles: { en: 'A' }, languages: ['constructor'] })).toBeNull();
		expect(wikimedia.actions).toEqual([]);
	});

	describe('the default length guards', () => {
		/** One sentence of exactly `length` characters. */
		const exact = (length: number) => `A${'a'.repeat(length - 2)}.`;

		async function walk(enLength: number) {
			const wikimedia = fakeWikimedia({
				action: byHost({
					'en.wikipedia.org': paragraphs(exact(enLength)),
					'de.wikipedia.org': paragraphs(LONG_DE),
				}),
			});
			const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, languages: ['en', 'de'] });
			const both = await wikipedia.getBiography({ titles: { en: 'A', de: 'B' } });
			const requests = wikimedia.actions.length;
			const alone = await wikipedia.getBiography({ language: 'en', title: 'A' });
			return { both, requests, alone };
		}

		it('39 characters are no biography', async () => {
			const { both, alone } = await walk(39);
			expect(alone).toBeNull();
			expect(both?.language).toBe('de');
		});

		it('40 characters are one, and a candidate a longer language beats', async () => {
			const { both, requests, alone } = await walk(40);
			expect(alone?.text).toHaveLength(40);
			expect(both?.language).toBe('de');
			expect(requests).toBe(2);
		});

		it('119 characters do not end the walk', async () => {
			const { both, requests, alone } = await walk(119);
			expect(alone?.text).toHaveLength(119);
			expect(both?.language).toBe('de');
			expect(requests).toBe(2);
		});

		it('120 characters end it: the next language is never read', async () => {
			const { both, requests } = await walk(120);
			expect(both).toMatchObject({ language: 'en' });
			expect(both?.text).toHaveLength(120);
			expect(requests).toBe(1);
		});

		it('a text is cut back to a sentence only when 122 characters remain', async () => {
			const read = async (length: number) => {
				const wikimedia = fakeWikimedia({
					action: () =>
						extractAnswer({ title: 'T', html: paragraphs(`${exact(length)} And then a tail`) }),
				});
				const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client });
				return wikipedia.getBiography({ language: 'en', title: 'T' });
			};
			expect((await read(121))?.text).toBe(`${exact(121)} And then a tail`);
			expect((await read(121))?.attribution.truncated).toBe(false);
			expect((await read(122))?.text).toBe(exact(122));
			expect((await read(122))?.attribution.truncated).toBe(true);
		});
	});

	it('takes the thresholds as options', async () => {
		const wikimedia = fakeWikimedia({
			action: byHost({
				'en.wikipedia.org': paragraphs(SHORT),
				'de.wikipedia.org': paragraphs(LONG_DE),
			}),
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			languages: ['en', 'de'],
			biography: { preferredLength: SHORT.length },
		});
		expect((await wikipedia.getBiography({ titles: { en: 'A', de: 'B' } }))?.language).toBe('en');
		expect(wikimedia.actions).toHaveLength(1);

		const strict = createWikipediaClient({
			wikimedia: wikimedia.client,
			languages: ['en'],
			biography: { minLength: SHORT.length + 1 },
		});
		expect(await strict.getBiography({ titles: { en: 'A' } })).toBeNull();
	});
});

describe('getBiography: misses', () => {
	const TTL = { biographyMs: 5_000, biographyMissMs: 1_000 };

	async function read(answer: unknown) {
		const wikimedia = fakeWikimedia({ action: () => answer });
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache, ttl: TTL });
		const biography = await wikipedia.getBiography({ language: 'en', title: 'Example' });
		return { biography, cache, wikimedia, wikipedia };
	}
	const KEY = 'wikipedia:extract:v1:en:Example:1200:full';

	it('a missing page is null, remembered with the miss TTL', async () => {
		const { biography, cache } = await read(extractAnswer({ title: 'Example', missing: true }));
		expect(biography).toBeNull();
		expect(cache.writes).toEqual([{ key: KEY, ttlMs: 1_000, value: null }]);
	});

	it('an invalid title is null and logged', async () => {
		const warnings: string[] = [];
		const wikimedia = fakeWikimedia({ action: () => extractAnswer({ title: 'Example', invalid: true }) });
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			logger: { debug: () => {}, warn: (message) => warnings.push(message) },
		});
		expect(await wikipedia.getBiography({ language: 'en', title: 'Example' })).toBeNull();
		expect(warnings).toHaveLength(1);
	});

	it('a disambiguation page is null by its page property, whatever its text', async () => {
		const { biography, cache } = await read(
			extractAnswer({ title: 'Example', html: paragraphs(LONG), disambiguation: true }),
		);
		expect(biography).toBeNull();
		expect(cache.writes).toEqual([{ key: KEY, ttlMs: 1_000, value: null }]);
	});

	it('a redirect that lands on a disambiguation page is caught too', async () => {
		const { biography } = await read(
			extractAnswer({
				title: 'Example (disambiguation)',
				redirectedFrom: 'Example',
				html: paragraphs(LONG),
				disambiguation: true,
			}),
		);
		expect(biography).toBeNull();
	});

	it('a text under the minimum is null; its raw extract is kept like any other', async () => {
		const html = '<h2>Members</h2><ul><li>A</li><li>B</li></ul>';
		const { biography, cache, wikimedia, wikipedia } = await read(
			extractAnswer({ title: 'Example', html }),
		);
		expect(biography).toBeNull();
		expect(cache.writes).toEqual([{ key: KEY, ttlMs: 5_000, value: { title: 'Example', html } }]);
		// Judged again from the stored extract, without a request.
		expect(await wikipedia.getBiography({ language: 'en', title: 'Example' })).toBeNull();
		expect(wikimedia.actions).toHaveLength(1);
	});

	it('an empty extract is null, remembered with the miss TTL', async () => {
		const { biography, cache } = await read(extractAnswer({ title: 'Example', html: '' }));
		expect(biography).toBeNull();
		expect(cache.writes[0]?.ttlMs).toBe(1_000);
	});

	it('an empty text is null even with a minimum length of 0', async () => {
		for (const html of ['', '<h2>Members</h2>', '<p> </p>', '<p>(<span class="IPA">ˈɛɡ</span>)</p>']) {
			const wikimedia = fakeWikimedia({ action: () => extractAnswer({ title: 'Example', html }) });
			const wikipedia = createWikipediaClient({
				wikimedia: wikimedia.client,
				biography: { minLength: 0 },
			});
			expect(await wikipedia.getBiography({ language: 'en', title: 'Example' })).toBeNull();
		}
	});

	it('a minimum length of 0 lets the shortest text through, and an empty language is walked past', async () => {
		const wikimedia = fakeWikimedia({
			action: byHost({ 'en.wikipedia.org': '<h2>Members</h2>', 'de.wikipedia.org': '<p>A.</p>' }),
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			languages: ['en', 'de'],
			biography: { minLength: 0 },
		});
		expect(await wikipedia.getBiography({ titles: { en: 'A', de: 'B' } })).toMatchObject({
			text: 'A.',
			language: 'de',
		});
	});

	it('a transform that empties the text leaves no biography', async () => {
		const wikimedia = fakeWikimedia({
			action: () => extractAnswer({ title: 'Example', html: paragraphs(LONG) }),
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			biography: { minLength: 0, cleanup: { en: { transform: () => '' } } },
		});
		expect(await wikipedia.getBiography({ language: 'en', title: 'Example' })).toBeNull();
	});

	it('the miss TTL defaults to the hit TTL', async () => {
		const wikimedia = fakeWikimedia({ action: () => extractAnswer({ title: 'Example', missing: true }) });
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			cache,
			ttl: { biographyMs: 5_000 },
		});
		await wikipedia.getBiography({ language: 'en', title: 'Example' });
		expect(cache.writes[0]?.ttlMs).toBe(5_000);
	});

	it('a remembered miss costs no second request', async () => {
		const { wikimedia, wikipedia } = await read(extractAnswer({ title: 'Example', missing: true }));
		expect(await wikipedia.getBiography({ language: 'en', title: 'Example' })).toBeNull();
		expect(wikimedia.actions).toHaveLength(1);
	});
});

describe('getBiography: failures', () => {
	const apiError = new WikimediaApiError('synthetic', {
		provider: 'wikimedia',
		code: 'internal_api_error',
		host: 'de.wikipedia.org',
	});

	it('rejects for an error body and writes nothing for that article', async () => {
		const wikimedia = fakeWikimedia({
			action: (call) => {
				if (call.host === 'de.wikipedia.org') throw apiError;
				return extractAnswer({ title: 'A', html: paragraphs(SHORT) });
			},
		});
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			cache,
			languages: ['en', 'de'],
		});

		expect(await rejectionOf(wikipedia.getBiography({ titles: { en: 'A', de: 'B' } }))).toBe(apiError);
		// The language that answered stays stored for the retry.
		expect(cache.keys()).toEqual(['wikipedia:extract:v1:en:A:1200:full']);
	});

	it.each([
		['no query', { batchcomplete: true }],
		['no page entry', { batchcomplete: true, query: { pages: [] } }],
		['an empty body', null],
	])('rejects, and stores nothing, for an answer with %s', async (_name, body) => {
		const wikimedia = fakeWikimedia({ action: () => body });
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache });
		const error = await rejectionOf(wikipedia.getBiography({ language: 'en', title: 'A' }));
		expect(isParseError(error)).toBe(true);
		expect(error).toMatchObject({
			provider: 'wikipedia',
			url: 'https://en.wikipedia.org/w/api.php',
			message: 'wikipedia: en.wikipedia.org answered without a page entry',
		});
		expect(error).toBeInstanceOf(ParseError);
		expect(cache.writes).toEqual([]);
	});

	it('does not fall back to a later language when the first fails', async () => {
		const failure = new HttpError('synthetic', {
			provider: 'wikimedia',
			status: 503,
			url: 'https://x.test/',
		});
		const wikimedia = fakeWikimedia({
			action: (call) => {
				if (call.host === 'en.wikipedia.org') throw failure;
				return extractAnswer({ title: 'B', html: paragraphs(LONG_DE) });
			},
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, languages: ['en', 'de'] });
		expect(await rejectionOf(wikipedia.getBiography({ titles: { en: 'A', de: 'B' } }))).toBe(failure);
		expect(wikimedia.actions.map((call) => call.host)).toEqual(['en.wikipedia.org']);
	});

	it('reads the older page-map answer shape as well', async () => {
		const wikimedia = fakeWikimedia({
			action: (call) => ({
				query: {
					pages: {
						'-1': {
							ns: 0,
							title: call.params.titles,
							[call.params.titles === 'A' ? 'missing' : 'invalid']: '',
						},
					},
				},
			}),
		});
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache });
		expect(await wikipedia.getBiography({ language: 'en', title: 'A' })).toBeNull();
		expect(await wikipedia.getBiography({ language: 'en', title: 'B' })).toBeNull();
		// `missing: ''` and `invalid: ''` are read as the flags they are: the stored record is
		// "no article", not an article without text.
		expect(cache.writes.map((write) => write.value)).toEqual([null, null]);
	});
});

describe('getBiography: cache', () => {
	const html = paragraphs(`Jane Example (born 4 April 1998) is a singer. ${LONG}`);

	it('answers a second call without a request', async () => {
		const wikimedia = fakeWikimedia({ action: () => extractAnswer({ title: 'Jane Example', html }) });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client });
		const first = await wikipedia.getBiography({ language: 'en', title: 'Jane Example' });
		const second = await wikipedia.getBiography({ titles: { en: 'Jane_Example' } });
		expect(second?.text).toBe(first?.text);
		expect(wikimedia.actions).toHaveLength(1);
	});

	it('stores the raw extract, so other rules give another text without a request', async () => {
		const wikimedia = fakeWikimedia({ action: () => extractAnswer({ title: 'Jane Example', html }) });
		const cache = recordingCache();
		const neutral = createWikipediaClient({ wikimedia: wikimedia.client, cache });
		const withRules = createWikipediaClient({
			wikimedia: wikimedia.client,
			cache,
			biography: { cleanup: { en: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP } },
		});

		const plain = await neutral.getBiography({ language: 'en', title: 'Jane Example' });
		const cleaned = await withRules.getBiography({ language: 'en', title: 'Jane Example' });

		expect(plain?.text).toBe(`Jane Example (born 4 April 1998) is a singer. ${LONG}`);
		expect(cleaned?.text).toBe(`Jane Example is a singer. ${LONG}`);
		expect(wikimedia.actions).toHaveLength(1);
		expect(cache.writes).toEqual([
			{
				key: 'wikipedia:extract:v1:en:Jane Example:1200:full',
				ttlMs: 7 * 24 * 60 * 60 * 1000,
				value: { title: 'Jane Example', html },
			},
		]);
	});

	it('keys the extract by what changes the answer', async () => {
		const wikimedia = fakeWikimedia({ action: () => extractAnswer({ title: 'T', html }) });
		const cache = recordingCache();
		const intro = createWikipediaClient({
			wikimedia: wikimedia.client,
			cache,
			biography: { introOnly: true, maxChars: 600 },
		});
		await intro.getBiography({ language: 'de', title: 'T' });
		expect(cache.keys()).toEqual(['wikipedia:extract:v1:de:T:600:intro']);
	});

	it('merges the "*" rules with the language ones', async () => {
		const wikimedia = fakeWikimedia({
			action: () =>
				extractAnswer({
					title: 'T',
					html: paragraphs(`Jana (* 1998; bürgerlich Jana Muster) (born 1998) singt. ${LONG}`),
				}),
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			languages: ['de'],
			biography: {
				cleanup: {
					'*': WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
					de: WIKIPEDIA_DE_BIOGRAPHY_CLEANUP,
					fr: { transform: () => '' },
				},
			},
		});
		expect((await wikipedia.getBiography({ titles: { de: 'T' } }))?.text).toBe(`Jana singt. ${LONG}`);
	});

	it('refresh skips the read and writes again', async () => {
		let version = 1;
		const wikimedia = fakeWikimedia({
			action: () => extractAnswer({ title: 'T', html: paragraphs(`Version ${version}. ${LONG}`) }),
		});
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache });

		await wikipedia.getBiography({ language: 'en', title: 'T' });
		version = 2;
		const refreshed = await wikipedia.getBiography({ language: 'en', title: 'T' }, { refresh: true });
		const after = await wikipedia.getBiography({ language: 'en', title: 'T' });

		expect(refreshed?.text).toBe(`Version 2. ${LONG}`);
		expect(after?.text).toBe(`Version 2. ${LONG}`);
		expect(wikimedia.actions).toHaveLength(2);
		expect(cache.writes).toHaveLength(2);
	});

	describe('a failed read is never answered from a stored copy', () => {
		const failure = new HttpError('synthetic', {
			provider: 'wikimedia',
			status: 503,
			url: 'https://en.wikipedia.org/w/api.php',
		});

		/** A client over the default cache whose article can be switched to failing. */
		function switchable(first: unknown, cache?: Cache) {
			let answer: unknown = first;
			const wikimedia = fakeWikimedia({
				action: () => {
					if (answer instanceof Error) throw answer;
					return answer;
				},
			});
			const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache });
			return { wikimedia, wikipedia, set: (next: unknown) => (answer = next) };
		}

		it('a failed refresh rejects although a text is stored', async () => {
			const world = switchable(extractAnswer({ title: 'T', html: paragraphs(LONG) }));
			expect((await world.wikipedia.getBiography({ language: 'en', title: 'T' }))?.text).toBe(LONG);

			world.set(failure);
			expect(
				await rejectionOf(
					world.wikipedia.getBiography({ language: 'en', title: 'T' }, { refresh: true }),
				),
			).toBe(failure);
			// Every refresh asks again; none is answered from the copy the first one skipped.
			expect(
				await rejectionOf(
					world.wikipedia.getBiography({ language: 'en', title: 'T' }, { refresh: true }),
				),
			).toBe(failure);
			expect(world.wikimedia.actions).toHaveLength(3);
		});

		it('a failed refresh rejects although a miss is remembered', async () => {
			const world = switchable(extractAnswer({ title: 'T', missing: true }));
			expect(await world.wikipedia.getBiography({ language: 'en', title: 'T' })).toBeNull();

			world.set(failure);
			expect(
				await rejectionOf(
					world.wikipedia.getBiography({ language: 'en', title: 'T' }, { refresh: true }),
				),
			).toBe(failure);
		});

		it('a failed refresh of the first language does not hand out the second', async () => {
			let failing = false;
			const wikimedia = fakeWikimedia({
				action: (call) => {
					if (failing && call.host === 'en.wikipedia.org') throw failure;
					return extractAnswer({ title: 'T', html: paragraphs(SHORT) });
				},
			});
			const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, languages: ['en', 'de'] });
			await wikipedia.getBiography({ titles: { en: 'A', de: 'B' } });
			failing = true;
			expect(
				await rejectionOf(
					wikipedia.getBiography({ titles: { en: 'A', de: 'B' } }, { refresh: true }),
				),
			).toBe(failure);
		});

		it('an expired text does not answer a failure without refresh either', async () => {
			vi.useFakeTimers();
			try {
				const world = switchable(
					extractAnswer({ title: 'T', html: paragraphs(LONG) }),
					createMemoryCache(),
				);
				await world.wikipedia.getBiography({ language: 'en', title: 'T' });
				world.set(failure);
				// Inside the TTL the stored text is the answer and nothing is asked.
				expect((await world.wikipedia.getBiography({ language: 'en', title: 'T' }))?.text).toBe(LONG);
				expect(world.wikimedia.actions).toHaveLength(1);

				vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000 + 1);
				expect(await rejectionOf(world.wikipedia.getBiography({ language: 'en', title: 'T' }))).toBe(
					failure,
				);
			} finally {
				vi.useRealTimers();
			}
		});

		it('tells the cache so on every read', async () => {
			const seen: CacheWrapOptions<unknown>[] = [];
			const inner = recordingCache();
			const cache: Cache = {
				...inner,
				wrap: (key, ttlMs, fetcher, options) => {
					if (options !== undefined) seen.push(options as CacheWrapOptions<unknown>);
					return inner.wrap(key, ttlMs, fetcher, options);
				},
			};
			const world = switchable(extractAnswer({ title: 'T', html: paragraphs(LONG) }), cache);
			await world.wikipedia.getBiography({ language: 'en', title: 'T' });
			await world.wikipedia.getBiography({ language: 'en', title: 'T' }, { refresh: true });
			expect(seen.map((options) => options.refresh)).toEqual([false, true]);
			for (const options of seen) {
				expect(options.staleIfError?.(failure, 0, { title: 'T', html: 'x' })).toBe(false);
			}
		});
	});

	it.each([
		['the default cache', undefined],
		['no cache at all', false as const],
	])('two concurrent calls share one request with %s', async (_name, cache) => {
		const gate = deferred<unknown>();
		const wikimedia = fakeWikimedia({ action: () => gate.promise });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache });

		const first = wikipedia.getBiography({ language: 'en', title: 'T' });
		const second = wikipedia.getBiography({ titles: { en: 'T' } });
		await flush();
		expect(wikimedia.actions).toHaveLength(1);

		gate.resolve(extractAnswer({ title: 'T', html: paragraphs(LONG) }));
		expect((await first)?.text).toBe(LONG);
		expect((await second)?.text).toBe(LONG);
		expect(wikimedia.actions).toHaveLength(1);
	});

	it('without a cache every call asks again', async () => {
		const wikimedia = fakeWikimedia({
			action: () => extractAnswer({ title: 'T', html: paragraphs(LONG) }),
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache: false });
		await wikipedia.getBiography({ language: 'en', title: 'T' });
		await wikipedia.getBiography({ language: 'en', title: 'T' });
		expect(wikimedia.actions).toHaveLength(2);
	});
});

describe('getBiography: the two-language configuration', () => {
	// English first, German when English is missing or under 120 characters and German is
	// longer; both rule sets on both languages; only a full stop ends a sentence.
	function twoLanguageClient(table: Record<string, string | null>) {
		const wikimedia = fakeWikimedia({ action: byHost(table) });
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			languages: ['en', 'de'],
			biography: {
				maxChars: 1500,
				minLength: 40,
				preferredLength: 120,
				minLengthAfterSentenceTrim: 122,
				sentenceTerminators: ['.'],
				cleanup: {
					'*': mergeWikipediaCleanupRules(
						WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
						WIKIPEDIA_DE_BIOGRAPHY_CLEANUP,
					),
				},
			},
		});
		return { wikimedia, wikipedia };
	}
	const titles = { en: 'Jane Example', de: 'Jana Beispiel' };
	const enLong = paragraphs(
		`<b>Jane Example</b> (<i title="English pronunciation respelling">JAYN</i>; born 4 April 1998) is a singer. ${LONG} What a tail! And then she went on to...`,
	);
	const deLong = paragraphs(
		`<b>Jana Beispiel</b> (* 4. April 1998 in Musterstadt; bürgerlich Jana Muster) ist eine Sängerin. ${LONG_DE}`,
	);
	const enStub = paragraphs('<b>Jane Example</b> (born 4 April 1998) is a singer from Sampletown.');

	it('a full English article wins outright and German is never read', async () => {
		const { wikimedia, wikipedia } = twoLanguageClient({
			'en.wikipedia.org': enLong,
			'de.wikipedia.org': deLong,
		});
		const biography = await wikipedia.getBiography({ titles });
		expect(biography).toMatchObject({
			language: 'en',
			// Cut back to the last full stop: "!" is no sentence end in this configuration.
			text: `Jane Example is a singer. ${LONG}`,
			attribution: { truncated: true, articleUrl: 'https://en.wikipedia.org/wiki/Jane_Example' },
		});
		expect(wikimedia.actions.map((call) => [call.host, call.params.exchars])).toEqual([
			['en.wikipedia.org', '1500'],
		]);
	});

	it('an English stub loses to a longer German article', async () => {
		const { wikipedia } = twoLanguageClient({ 'en.wikipedia.org': enStub, 'de.wikipedia.org': deLong });
		expect(await wikipedia.getBiography({ titles })).toMatchObject({
			language: 'de',
			text: `Jana Beispiel ist eine Sängerin. ${LONG_DE}`,
		});
	});

	it('an English stub stays when German is shorter or missing', async () => {
		const shorterDe = paragraphs('<b>Jana Beispiel</b> (* 1998) ist eine Sängerin der Welt.');
		for (const de of [shorterDe, null]) {
			const { wikipedia } = twoLanguageClient({ 'en.wikipedia.org': enStub, 'de.wikipedia.org': de });
			expect(await wikipedia.getBiography({ titles })).toMatchObject({
				language: 'en',
				text: 'Jane Example is a singer from Sampletown.',
			});
		}
	});

	it('a missing English article leaves German, and nothing leaves null', async () => {
		const german = twoLanguageClient({ 'en.wikipedia.org': null, 'de.wikipedia.org': deLong });
		expect((await german.wikipedia.getBiography({ titles }))?.language).toBe('de');
		const none = twoLanguageClient({ 'en.wikipedia.org': null, 'de.wikipedia.org': null });
		expect(await none.wikipedia.getBiography({ titles })).toBeNull();
	});

	it('folds a failure into "no text" with one catch', async () => {
		const wikimedia = fakeWikimedia({
			action: () => {
				throw new Error('synthetic');
			},
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, languages: ['en', 'de'] });
		expect(await wikipedia.getBiography({ titles }).catch(() => null)).toBeNull();
	});
});
