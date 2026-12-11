import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/core/index';
import { createWikipediaClient, wikipediaArticleUrl } from '../../src/wikipedia/index';
import { textWorld } from './fixtures';

describe('edition codes that are not the edition subdomain', () => {
	it.each([
		['nb', 'no'],
		['be-x-old', 'be-tarask'],
	])('reads the single article { language: %s } from %s.wikipedia.org', async (code, subdomain) => {
		const { wikimedia, wikipedia } = textWorld();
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
		const { wikimedia, wikipedia } = textWorld({ languages: ['be-x-old', 'nb', 'en'] });
		const titles = { 'be-tarask': 'Тарашкевіца', no: 'Norsk tittel', en: 'English' };
		const first = await wikipedia.getBiography({ titles });
		expect(first).toMatchObject({ language: 'be-tarask', title: 'Тарашкевіца' });
		expect(wikimedia.actions.map((call) => call.host)).toEqual(['be-tarask.wikipedia.org']);

		const second = await wikipedia.getBiography({ titles: { no: 'Norsk tittel', en: 'English' } });
		expect(second).toMatchObject({ language: 'no', title: 'Norsk tittel' });
		expect(wikimedia.actions[1]?.host).toBe('no.wikipedia.org');
	});

	it('reads a per-call list and a hand-written table under either code of an edition', async () => {
		const { wikimedia, wikipedia } = textWorld();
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
		const { wikimedia, wikipedia } = textWorld({ languages: ['nb', 'no'] });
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
		const { wikipedia } = textWorld({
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
		const { wikimedia } = textWorld();
		for (const languages of ['en', [], ['nb', 'be_x_oldwiki']]) {
			expect(() =>
				createWikipediaClient({ wikimedia: wikimedia.client, languages: languages as string[] }),
			).toThrow(ConfigError);
		}
	});
});
