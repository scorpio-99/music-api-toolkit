import { describe, expect, it } from 'vitest';
import {
	IDENTITY_DEFAULT_APPLE_STOREFRONTS,
	IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY,
	type IdentityArtistLinks,
} from '../../src/identity/index';
import { entities } from '../wikidata/helpers';
import {
	APPLE_ID,
	Q1,
	SEARCH,
	claimValues,
	createWorld,
	labelsOf,
	recordingCache,
	searchHit,
	sitelinks,
} from './fixtures';

describe('languages, titles and the home edition', () => {
	const LANGUAGES = ['en', 'de'];
	/** The caller-side adapter that turns the result back into two fixed titles and a home
	 *  article outside them. */
	function twoLanguageShape(links: IdentityArtistLinks): {
		en: string | null;
		de: string | null;
		home: { lang: string; title: string } | null;
	} {
		const home =
			links.homeLanguage !== null && !LANGUAGES.includes(links.homeLanguage)
				? { lang: links.homeLanguage, title: links.titles[links.homeLanguage] as string }
				: null;
		return { en: links.titles.en ?? null, de: links.titles.de ?? null, home };
	}

	it('reproduces two fixed languages plus a home edition purely by configuration', async () => {
		const world = createWorld(
			{
				[SEARCH]: searchHit(Q1, 30),
				[`sitelinks:${Q1}`]: sitelinks(Q1, {
					en: 'Example Artist',
					de: 'Example Artist (Band)',
					ja: 'Example Artist (JA)',
					hu: 'Example Artist (HU)',
				}),
				[`claims:${Q1}:P495`]: claimValues('P495', { id: 'Q17' }),
				'labels:Q17': entities({ Q17: labelsOf({ de: 'Japan (de)', mul: 'Japan (mul)' }) }),
			},
			{ bridge: { languages: LANGUAGES } },
		);
		const { links } = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(links.titles).toEqual({
			en: 'Example Artist',
			de: 'Example Artist (Band)',
			ja: 'Example Artist (JA)',
		});
		expect(links.homeLanguage).toBe('ja');
		expect(twoLanguageShape(links)).toEqual({
			en: 'Example Artist',
			de: 'Example Artist (Band)',
			home: { lang: 'ja', title: 'Example Artist (JA)' },
		});
		// The label follows the language order, then the multilingual label.
		expect(links.origin).toEqual({ qid: 'Q17', label: 'Japan (de)' });
		const labels = world.params.find((query) => query.get('props') === 'labels');
		expect(labels?.get('languages')).toBe('en|de|mul');
		// One sitelinks read covers the languages and every edition of the table.
		const filter =
			world.params.find((query) => query.get('props') === 'sitelinks')?.get('sitefilter') ?? '';
		expect(filter.split('|')).toEqual(expect.arrayContaining(['enwiki', 'dewiki', 'jawiki', 'kowiki']));
		expect(filter.split('|')).not.toContain('huwiki');
	});

	it('names a home edition that is one of the languages, which the adapter reads as no extra article', async () => {
		const world = createWorld(
			{
				[SEARCH]: searchHit(Q1, 30),
				[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist', de: 'Example Artist (Band)' }),
				[`claims:${Q1}:P27`]: claimValues('P27', { id: 'Q183' }),
				'labels:Q183': entities({ Q183: labelsOf({ en: 'Germany' }) }),
			},
			{ bridge: { languages: LANGUAGES } },
		);
		const { links } = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(links.homeLanguage).toBe('de');
		expect(links.origin).toEqual({ qid: 'Q183', label: 'Germany' });
		expect(twoLanguageShape(links)).toEqual({
			en: 'Example Artist',
			de: 'Example Artist (Band)',
			home: null,
		});
	});

	it('has no home edition for a country outside the table, or when the home article does not exist', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 30),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
			[`claims:${Q1}:P495`]: [claimValues('P495', { id: 'Q17' })],
			'labels:Q17': entities({ Q17: labelsOf({}) }),
		});
		const { links } = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(links).toMatchObject({ titles: { en: 'Example Artist' }, homeLanguage: null });
		expect(links.origin).toEqual({ qid: 'Q17', label: null });
	});

	it('takes an overriding table and `false` for none', async () => {
		const routes = () => ({
			[SEARCH]: searchHit(Q1, 30),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist', is: 'Example Artist (IS)', ja: 'JA' }),
			[`claims:${Q1}:P495`]: claimValues('P495', { id: 'Q189' }),
			'labels:Q189': entities({ Q189: labelsOf({ en: 'Iceland' }) }),
		});
		const extended = createWorld(routes(), {
			bridge: { homeWikiByCountry: { ...IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY, Q189: 'is' } },
		});
		const first = await extended.bridge.resolveArtistLinks(APPLE_ID);
		expect(first.links).toMatchObject({
			titles: { en: 'Example Artist', is: 'Example Artist (IS)' },
			homeLanguage: 'is',
		});

		const none = createWorld(routes(), { bridge: { homeWikiByCountry: false } });
		const second = await none.bridge.resolveArtistLinks(APPLE_ID);
		expect(second.links).toMatchObject({ titles: { en: 'Example Artist' }, homeLanguage: null });
		expect(none.params.find((query) => query.get('props') === 'sitelinks')?.get('sitefilter')).toBe(
			'enwiki',
		);
	});

	it('keeps two bridges with different settings apart on one cache', async () => {
		const cache = recordingCache();
		const routes = () => ({
			[SEARCH]: searchHit(Q1, 30),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist', de: 'Example Artist (Band)' }),
		});
		const english = createWorld(routes(), { cache });
		const german = createWorld(routes(), { cache, bridge: { languages: ['de'] } });
		const first = await english.bridge.resolveArtistLinks(APPLE_ID);
		const second = await german.bridge.resolveArtistLinks(APPLE_ID);
		expect(first.links.titles).toEqual({ en: 'Example Artist' });
		expect(second.links.titles).toEqual({ de: 'Example Artist (Band)' });
	});

	it('ships frozen default tables', () => {
		expect(IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY).toMatchObject({
			Q17: 'ja',
			Q183: 'de',
			Q30: 'en',
			Q145: 'en',
		});
		expect(Object.isFrozen(IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY)).toBe(true);
		expect(Object.isFrozen(IDENTITY_DEFAULT_APPLE_STOREFRONTS)).toBe(true);
		expect(IDENTITY_DEFAULT_APPLE_STOREFRONTS).toContain('ie');
	});
});
