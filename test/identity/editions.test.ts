import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/core/index';
import { editionSubdomain, languageOfEdition } from '../../src/identity/editions';
import { articleUrl } from '../../src/wikipedia/index';
import { entities, labelsOf } from '../wikidata/helpers';
import { APPLE_ID, Q1, claimValues, createWorld, searchHit, sitelinks, type Routes } from './fixtures';

const SEARCH = `search:P2850=${APPLE_ID}`;

describe('edition names', () => {
	it('reads an older or language-code name as the edition subdomain', () => {
		expect(editionSubdomain('be-x-old')).toBe('be-tarask');
		expect(editionSubdomain('nb')).toBe('no');
		for (const edition of ['en', 'no', 'be-tarask', 'zh-min-nan', 'zh-classical', 'simple', 'toString']) {
			expect(editionSubdomain(edition)).toBe(edition);
		}
	});

	it.each([
		['be-x-old', 'be-tarask'],
		['be-tarask', 'be-tarask'],
		['zh-classical', 'lzh'],
		['zh-min-nan', 'nan'],
		['zh-yue', 'yue'],
		['bat-smg', 'sgs'],
		['fiu-vro', 'vro'],
		['roa-rup', 'rup'],
		['no', 'nb'],
		['nb', 'nb'],
		['simple', 'en'],
		['en', 'en'],
		['pt', 'pt'],
		['constructor', 'constructor'],
	])('names the language of the %s edition: %s', (edition, language) => {
		expect(languageOfEdition(edition)).toBe(language);
	});
});

describe('a bridge configured with an edition whose name is not its language', () => {
	function routes(titles: Record<string, string>): Routes {
		return {
			[SEARCH]: searchHit(Q1, 3),
			[`sitelinks:${Q1}`]: sitelinks(Q1, titles),
			[`claims:${Q1}:P495`]: claimValues('P495', { id: 'Q184' }),
		};
	}

	it('finds the be-x-old sitelink for `be-x-old` and keys it by the real subdomain', async () => {
		const world = createWorld(
			{
				...routes({ 'be-x-old': 'Прыклад', en: 'Example' }),
				'labels:Q184': entities({ Q184: labelsOf({ 'be-tarask': 'Беларусь' }) }),
			},
			{ bridge: { languages: ['be-x-old'], homeWikiByCountry: false } },
		);
		const { links } = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(links.titles).toEqual({ 'be-tarask': 'Прыклад' });
		expect(links.origin).toEqual({ qid: 'Q184', label: 'Беларусь' });
		const [key, title] = Object.entries(links.titles)[0] as [string, string];
		expect(articleUrl(key, title)).toMatch(/^https:\/\/be-tarask\.wikipedia\.org\/wiki\//);
		expect(await world.bridge.getArticleTitles(APPLE_ID)).toMatchObject({
			titles: { 'be-tarask': 'Прыклад' },
		});
	});

	it('asks labels in the language code and keeps titles under the subdomain', async () => {
		const world = createWorld(
			{
				...routes({ 'zh-min-nan': 'Lē-chú', no: 'Eksempel' }),
				'labels:Q184': entities({ Q184: labelsOf({ nb: 'Belarus (nb)', en: 'Belarus' }) }),
			},
			{
				bridge: {
					languages: ['zh-min-nan', 'nb', 'simple'],
					homeWikiByCountry: { Q184: 'be-x-old' },
				},
			},
		);
		const { links } = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(links.titles).toEqual({ 'zh-min-nan': 'Lē-chú', no: 'Eksempel' });
		expect(links.origin?.label).toBe('Belarus (nb)');
		const labels = world.params.find((query) => query.get('props') === 'labels');
		expect(labels?.get('languages')).toBe('nan|nb|en|mul');
		const sites = world.params.find((query) => query.get('props') === 'sitelinks');
		expect(sites?.get('sitefilter')?.split('|').sort()).toEqual([
			'be_x_oldwiki',
			'nowiki',
			'simplewiki',
			'zh_min_nanwiki',
		]);
	});

	it('selects the home edition written under its old name', async () => {
		const world = createWorld(routes({ 'be-x-old': 'Прыклад', en: 'Example' }), {
			bridge: { languages: ['en'], homeWikiByCountry: { Q184: 'be-x-old' } },
		});
		const { links } = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(links.titles).toEqual({ en: 'Example', 'be-tarask': 'Прыклад' });
		expect(links.homeLanguage).toBe('be-tarask');
	});

	it('still refuses a code that is no edition name', () => {
		expect(() => createWorld({}, { bridge: { languages: ['be_x_oldwiki'] } })).toThrow(ConfigError);
	});
});
