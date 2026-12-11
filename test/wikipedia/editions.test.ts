import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/core/index';
import { createWikipediaClient, wikipediaArticleUrl } from '../../src/wikipedia/index';
import { at, extractAnswer, fakeWikimedia, pageviewAnswer, paragraphs, prose } from './fixtures';

const NOW = at('2024-03-02T12:00:00Z');

/** Every extract read answers a full biography under the title asked for. */
function world(config: Partial<Parameters<typeof createWikipediaClient>[0]> = {}) {
	const wikimedia = fakeWikimedia({
		action: (call) => extractAnswer({ title: call.params.titles ?? '', html: paragraphs(prose(4)) }),
		json: () => pageviewAnswer([['20240101', 5]]),
	});
	const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW, ...config });
	return { wikimedia, wikipedia };
}

describe('edition codes that are not the edition subdomain', () => {
	it.each([
		['nb', 'no'],
		['be-x-old', 'be-tarask'],
	])('reads the single article { language: %s } from %s.wikipedia.org', async (code, subdomain) => {
		const { wikimedia, wikipedia } = world();
		const biography = await wikipedia.getBiography({ language: code, title: 'Tittel' });
		expect(wikimedia.actions.map((call) => call.host)).toEqual([`${subdomain}.wikipedia.org`]);
		expect(biography?.language).toBe(subdomain);
		expect(biography?.attribution.articleUrl).toBe(`https://${subdomain}.wikipedia.org/wiki/Tittel`);

		const series = await wikipedia.getPageviews({ language: code, title: 'Tittel' });
		expect(wikimedia.json[0]?.url).toContain(`/per-article/${subdomain}.wikipedia/`);
		expect(series.article).toEqual({ language: subdomain, title: 'Tittel' });
		expect(wikipediaArticleUrl(code, 'Tittel')).toBe(`https://${subdomain}.wikipedia.org/wiki/Tittel`);
	});

	it('walks configured `be-x-old` and `nb` over titles keyed by subdomain, as Wikidata returns them', async () => {
		const { wikimedia, wikipedia } = world({ languages: ['be-x-old', 'nb', 'en'] });
		const titles = { 'be-tarask': 'Тарашкевіца', no: 'Norsk tittel', en: 'English' };
		const first = await wikipedia.getBiography({ titles });
		expect(first).toMatchObject({ language: 'be-tarask', title: 'Тарашкевіца' });
		expect(wikimedia.actions.map((call) => call.host)).toEqual(['be-tarask.wikipedia.org']);

		const second = await wikipedia.getBiography({ titles: { no: 'Norsk tittel', en: 'English' } });
		expect(second).toMatchObject({ language: 'no', title: 'Norsk tittel' });
		expect(wikimedia.actions[1]?.host).toBe('no.wikipedia.org');
	});

	it('reads a per-call list and a hand-written table under either code of an edition', async () => {
		const { wikimedia, wikipedia } = world();
		const biography = await wikipedia.getBiography({
			titles: { nb: 'Skrevet for hånd', 'be-x-old': 'Уручную' },
			languages: ['no', 'be-tarask'],
		});
		expect(biography).toMatchObject({ language: 'no', requestedTitle: 'Skrevet for hånd' });
		expect(wikimedia.actions[0]).toMatchObject({
			host: 'no.wikipedia.org',
			params: { titles: 'Skrevet for hånd' },
		});
		// The subdomain's own entry wins over the other code of the same edition.
		const both = await wikipedia.getBiography({
			titles: { nb: 'Under nb', no: 'Under no' },
			languages: ['nb'],
		});
		expect(both?.requestedTitle).toBe('Under no');
	});

	it('counts `nb` and `no` as one edition: one request, one summand', async () => {
		const { wikimedia, wikipedia } = world({ languages: ['nb', 'no'] });
		await wikipedia.getBiography({ titles: { no: 'Tittel' } });
		expect(wikimedia.actions).toHaveLength(1);

		const total = await wikipedia.getPageviewTotal([
			{ language: 'nb', title: 'Tittel' },
			{ language: 'no', title: 'Tittel' },
		]);
		expect(wikimedia.json).toHaveLength(1);
		expect(total.editions).toEqual([{ article: { language: 'no', title: 'Tittel' }, total: 5 }]);
	});

	it('applies clean-up rules written under either code of an edition', async () => {
		const { wikipedia } = world({
			biography: {
				cleanup: {
					nb: { transform: (text) => `nb: ${text}` },
					'be-x-old': { transform: (text) => `old: ${text}` },
					'be-tarask': { transform: (text) => `tarask: ${text}` },
				},
			},
		});
		expect((await wikipedia.getBiography({ language: 'no', title: 'T' }))?.text).toMatch(/^nb: /);
		expect((await wikipedia.getBiography({ language: 'be-x-old', title: 'T' }))?.text).toMatch(
			/^tarask: /,
		);
	});

	it('refuses a `languages` that is not a list of edition codes', () => {
		const { wikimedia } = world();
		for (const languages of ['en', [], ['nb', 'be_x_oldwiki']]) {
			expect(() =>
				createWikipediaClient({ wikimedia: wikimedia.client, languages: languages as string[] }),
			).toThrow(ConfigError);
		}
	});
});

describe('callbacks of the caller', () => {
	it('a transform that throws or returns no string leaves the text and is reported', async () => {
		const warnings: string[] = [];
		const { wikipedia } = world({
			logger: { debug: () => {}, warn: (message) => warnings.push(message) },
			biography: {
				cleanup: {
					en: {
						transform: () => {
							throw new Error('synthetic');
						},
					},
					de: { transform: () => 7 as unknown as string },
				},
			},
		});
		const plain = (await world().wikipedia.getBiography({ language: 'en', title: 'T' }))?.text;
		expect(plain).toBeTruthy();
		expect((await wikipedia.getBiography({ language: 'en', title: 'T' }))?.text).toBe(plain);
		expect((await wikipedia.getBiography({ language: 'de', title: 'T' }))?.text).toBe(plain);
		expect(warnings).toEqual([
			'wikipedia: `cleanup.transform` threw; text left as it was',
			'wikipedia: `cleanup.transform` returned no string; text left as it was',
		]);
	});

	it('a logger that throws or rejects neither fails a read nor leaves a rejection behind', async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			for (const logger of [
				{
					debug: () => {
						throw new Error('synthetic logger');
					},
					warn: () => {
						throw new Error('synthetic logger');
					},
				},
				{
					debug: () => Promise.reject(new Error('synthetic logger')) as unknown as void,
					warn: () => Promise.reject(new Error('synthetic logger')) as unknown as void,
				},
			]) {
				const wikimedia = fakeWikimedia({
					// A missing page is logged at `debug`, an invalid title at `warn`.
					action: (call) =>
						extractAnswer({
							title: call.params.titles ?? '',
							missing: call.params.titles === 'Missing',
							invalid: call.params.titles === 'Invalid',
						}),
					// No data for the title is logged at `debug`.
					json: () => null,
				});
				const wikipedia = createWikipediaClient({
					wikimedia: wikimedia.client,
					now: () => NOW,
					logger,
				});
				expect(await wikipedia.getBiography({ language: 'en', title: 'Missing' })).toBeNull();
				expect(await wikipedia.getBiography({ language: 'en', title: 'Invalid' })).toBeNull();
				expect((await wikipedia.getPageviews({ language: 'en', title: 'T' })).total).toBe(0);
			}
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});
});
