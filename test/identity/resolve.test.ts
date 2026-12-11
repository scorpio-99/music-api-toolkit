import { describe, expect, it } from 'vitest';
import { ConfigError, MusicApiError, ParseError, isParseError, type CachePeek } from '../../src/core/index';
import {
	IDENTITY_DEFAULT_APPLE_STOREFRONTS,
	IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY,
	createIdentityBridge,
	type IdentityArtistLinks,
	type IdentityBridgeConfig,
} from '../../src/identity/index';
import { entities, sitelinksOf } from '../wikidata/helpers';
import {
	APPLE_ID,
	MBID_A,
	MBID_B,
	Q1,
	Q2,
	claimValues,
	claims,
	createWorld,
	errorBody,
	labelsOf,
	musicBrainzDown,
	rankedClaim,
	recordingCache,
	rejectionOf,
	searchHit,
	searchNone,
	sitelinks,
	wikidataRelation,
} from './fixtures';

const SEARCH = `search:P2850=${APPLE_ID}`;
const LINKS_PREFIX = 'identity:links:v1:';

function linksKeys(written: readonly string[]): { wikidataOnly: string[]; musicBrainz: string[] } {
	const keys = written.filter((key) => key.startsWith(LINKS_PREFIX));
	return {
		wikidataOnly: keys.filter((key) => !key.includes(':mb:')),
		musicBrainz: keys.filter((key) => key.includes(':mb:')),
	};
}

describe('resolveArtistLinks: the Apple id route', () => {
	it('assembles the full shape from the slim reads and answers warm without a request', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 30),
			[`sitelinks:${Q1}`]: sitelinks(Q1, {
				en: 'Example Artist',
				ja: 'Example Artist (JA)',
				fr: 'Exemple',
			}),
			[`claims:${Q1}:P434`]: claims(
				'P434',
				rankedClaim(MBID_B),
				rankedClaim(MBID_A.toUpperCase(), 'preferred'),
			),
			[`claims:${Q1}:P2031`]: claimValues('P2031', { time: '+1998-04-04T00:00:00Z' }),
			[`claims:${Q1}:P495`]: claimValues('P495', { id: 'Q17' }),
			'labels:Q17': entities({ Q17: labelsOf({ en: 'Japan' }) }),
		});
		const result = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(result).toEqual({
			status: 'found',
			partial: false,
			links: {
				qid: Q1,
				mbid: MBID_A,
				activeSince: 1998,
				origin: { qid: 'Q17', label: 'Japan' },
				titles: { en: 'Example Artist', ja: 'Example Artist (JA)' },
				homeLanguage: 'ja',
				matchedBy: 'apple-id',
			},
		});
		// The fallback property of a pair is read only when the first gave nothing.
		expect(world.count(`claims:${Q1}:P571`)).toBe(1);
		expect(world.count(`claims:${Q1}:P27`)).toBe(0);
		expect(world.musicbrainz.lookups).toHaveLength(0);

		const requests = world.sent.length;
		await expect(world.bridge.resolveArtistLinks(Number(APPLE_ID))).resolves.toEqual(result);
		expect(world.sent).toHaveLength(requests);
	});

	it('caches a definitive miss and does not ask again', async () => {
		const world = createWorld({ [SEARCH]: searchNone() });
		const result = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(result).toMatchObject({ status: 'none', partial: false });
		expect(result.links).toMatchObject({ qid: null, mbid: null, matchedBy: null, titles: {} });
		expect(linksKeys(world.cache.written).wikidataOnly).toHaveLength(1);

		await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(world.sent).toEqual([SEARCH]);
	});

	it('tells a search that did not answer from an artist without an item, and stores nothing', async () => {
		const world = createWorld({ [SEARCH]: [errorBody('internal_api_error_DBQueryError'), searchNone()] });
		const failed = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(failed).toMatchObject({ status: 'failed', partial: false, links: { qid: null } });
		expect(failed.error).toBeInstanceOf(Error);
		expect(world.cache.written).toEqual([]);

		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'none' });
	});

	it('rejects a non-numeric Apple id with TypeError and no request', async () => {
		const world = createWorld({});
		for (const id of ['abc', '12 OR 1', '', '1e3', 1.5]) {
			expect(await rejectionOf(world.bridge.resolveArtistLinks(id))).toBeInstanceOf(TypeError);
		}
		expect(world.sent).toEqual([]);
		expect(world.musicbrainz.lookups).toEqual([]);
	});

	it('joins concurrent resolves of one artist', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 3),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		const [first, second] = await Promise.all([
			world.bridge.resolveArtistLinks(APPLE_ID),
			world.bridge.resolveArtistLinks(APPLE_ID),
		]);
		expect(second).toEqual(first);
		expect(world.count('search:')).toBe(1);
		expect(world.count('sitelinks:')).toBe(1);
	});
});

describe('resolveArtistLinks: the MusicBrainz route', () => {
	it('is taken when the Apple id search answers with an error body; cached under the MusicBrainz entry only', async () => {
		const world = createWorld({
			[SEARCH]: errorBody('internal_api_error_DBQueryError'),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		world.musicbrainz.onLookup = () => [MBID_A];
		world.musicbrainz.onRelations = () => [wikidataRelation(Q1)];

		const result = await world.bridge.resolveArtistLinks(APPLE_ID, {
			musicBrainzMode: 'when-unbridged-or-no-mbid',
		});
		expect(result).toMatchObject({
			status: 'found',
			partial: false,
			links: {
				qid: Q1,
				mbid: MBID_A,
				matchedBy: 'musicbrainz',
				titles: { en: 'Example Artist' },
			},
		});
		const keys = linksKeys(world.cache.written);
		expect(keys.musicBrainz).toHaveLength(1);
		expect(keys.wikidataOnly).toHaveLength(0);
		expect(world.cache.written).not.toContain(`wikidata:ext:v1:P2850:${APPLE_ID}`);
	});

	it('takes the same route in the when-unbridged mode, without asking the failed search twice', async () => {
		const world = createWorld({
			[SEARCH]: errorBody('internal_api_error_DBQueryError'),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		world.musicbrainz.onLookup = () => [MBID_A];
		world.musicbrainz.onRelations = () => [wikidataRelation(Q1)];

		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' }),
		).resolves.toMatchObject({ status: 'found', links: { qid: Q1, matchedBy: 'musicbrainz' } });
		expect(world.count('search:P2850')).toBe(1);
	});

	it.each(['when-unbridged', 'when-unbridged-or-no-mbid'] as const)(
		'answers "failed" and caches nothing when the search failed and MusicBrainz says none (%s)',
		async (mode) => {
			const world = createWorld({ [SEARCH]: errorBody('internal_api_error_DBQueryError') });
			const result = await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: mode });
			expect(result).toMatchObject({ status: 'failed', links: { qid: null, mbid: null } });
			expect(world.musicbrainz.lookups).toHaveLength(1);
			expect(world.writtenKeys(LINKS_PREFIX)).toEqual([]);
		},
	);

	it('reaches the item through P434 when MusicBrainz has the artist but no Wikidata relation', async () => {
		const world = createWorld({
			[SEARCH]: searchNone(),
			[`search:P434=${MBID_A}`]: searchHit(Q1, 5),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		// An upper-case id is accepted and followed lower-cased.
		world.musicbrainz.onLookup = () => [MBID_A.toUpperCase()];
		world.musicbrainz.onRelations = () => [
			{ type: 'streaming', url: `https://www.wikidata.org/wiki/${Q2}`, ended: false },
		];

		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		expect(result).toMatchObject({
			status: 'found',
			links: { qid: Q1, mbid: MBID_A, matchedBy: 'musicbrainz' },
		});
		expect(world.musicbrainz.relationReads).toEqual([MBID_A]);
		expect(world.sent).toContain(`search:P434=${MBID_A}`);
	});

	it('caches "none" with the MBID when MusicBrainz knows the artist and no item carries it', async () => {
		const world = createWorld({ [SEARCH]: searchNone(), [`search:P434=${MBID_A}`]: searchNone() });
		world.musicbrainz.onLookup = () => [MBID_A];

		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		expect(result).toMatchObject({
			status: 'none',
			partial: false,
			links: { qid: null, mbid: MBID_A, matchedBy: null },
		});
		expect(linksKeys(world.cache.written).musicBrainz).toHaveLength(1);

		const requests = world.sent.length;
		await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		expect(world.sent).toHaveLength(requests);
		expect(world.musicbrainz.lookups).toHaveLength(1);
	});

	it('answers "failed" and caches no links when the P434 search did not answer', async () => {
		const world = createWorld({
			[SEARCH]: searchNone(),
			[`search:P434=${MBID_A}`]: errorBody('internal_api_error_DBQueryError'),
		});
		world.musicbrainz.onLookup = () => [MBID_A];

		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		expect(result.status).toBe('failed');
		expect(linksKeys(world.cache.written).musicBrainz).toEqual([]);
	});

	it('takes the first artist when the URL forms lead to more than one', async () => {
		const world = createWorld({
			[SEARCH]: searchNone(),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		world.musicbrainz.onLookup = () => [MBID_A, MBID_B];
		world.musicbrainz.onRelations = (mbid) =>
			mbid === MBID_A ? [wikidataRelation(Q1)] : [wikidataRelation(Q2)];

		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		expect(result.links).toMatchObject({ qid: Q1, mbid: MBID_A });
		expect(world.musicbrainz.relationReads).toEqual([MBID_A]);
	});

	it('never follows a value from MusicBrainz that is not a UUID', async () => {
		const world = createWorld({ [SEARCH]: searchNone() });
		world.musicbrainz.onLookup = () => ['../../x?inc='];
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		expect(result).toMatchObject({ status: 'none', links: { mbid: null } });
		expect(world.musicbrainz.relationReads).toEqual([]);
	});

	it('asks for every storefront form and the legacy form in one lookup; a custom list replaces them', async () => {
		const world = createWorld({ [SEARCH]: searchNone() });
		await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		expect(world.musicbrainz.lookups).toHaveLength(1);
		const urls = world.musicbrainz.lookups[0] ?? [];
		expect(urls).toHaveLength(IDENTITY_DEFAULT_APPLE_STOREFRONTS.length + 1);
		expect(urls).toContain(`https://music.apple.com/ie/artist/${APPLE_ID}`);
		expect(urls).toContain(`https://music.apple.com/us/artist/${APPLE_ID}`);
		expect(urls).toContain(`https://itunes.apple.com/us/artist/id${APPLE_ID}`);

		const custom = createWorld({ [SEARCH]: searchNone() }, { bridge: { appleStorefronts: ['jp'] } });
		await custom.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		expect(custom.musicbrainz.lookups).toEqual([
			[
				`https://music.apple.com/jp/artist/${APPLE_ID}`,
				`https://itunes.apple.com/us/artist/id${APPLE_ID}`,
			],
		]);
	});

	it('extends the default storefronts by spreading them', async () => {
		const world = createWorld(
			{ [SEARCH]: searchNone() },
			{ bridge: { appleStorefronts: [...IDENTITY_DEFAULT_APPLE_STOREFRONTS, 'mx'] } },
		);
		await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		const urls = world.musicbrainz.lookups[0] ?? [];
		expect(urls).toHaveLength(IDENTITY_DEFAULT_APPLE_STOREFRONTS.length + 2);
		expect(urls).toContain(`https://music.apple.com/mx/artist/${APPLE_ID}`);
		expect(urls).toContain(`https://music.apple.com/us/artist/${APPLE_ID}`);
	});

	it('fails with a ParseError when the sitelinks read gives no answer for the item', async () => {
		const warnings: string[] = [];
		const wikidata = {
			findEntityByExternalId: async () => ({ qid: Q1, sitelinkCount: 3 }),
			getSitelinks: async () => ({}),
		} as unknown as IdentityBridgeConfig['wikidata'];
		const bridge = createIdentityBridge({
			wikidata,
			logger: { debug: () => {}, warn: (message) => warnings.push(message) },
		});
		const result = await bridge.resolveEntityLinks(Q1);
		expect(result.status).toBe('failed');
		expect(isParseError(result.error)).toBe(true);
		expect(result.error).toBeInstanceOf(ParseError);
		expect(result.error).toBeInstanceOf(MusicApiError);
		expect(result.error).toMatchObject({
			name: 'ParseError',
			provider: 'identity',
			url: 'https://www.wikidata.org/w/api.php',
			message: `identity: the sitelinks read gave no answer for ${Q1}`,
		});
		expect(warnings.join('\n')).toContain('www.wikidata.org');
	});

	it('a logger that throws or rejects does not turn a result into a rejection', async () => {
		for (const report of [
			() => {
				throw new Error('synthetic logger');
			},
			() => Promise.reject(new Error('synthetic logger')) as unknown as void,
		]) {
			const world = createWorld(
				{ [SEARCH]: errorBody('internal_api_error_DBQueryError') },
				{ bridge: { logger: { debug: report, warn: report } } },
			);
			const result = await world.bridge.resolveArtistLinks(APPLE_ID);
			expect(result.status).toBe('failed');
		}
	});

	it('writes every key in the shape <module>:<scope>:v1:…', async () => {
		const world = createWorld({
			[SEARCH]: searchNone(),
			'names:Example Artist': { body: { search: [], success: 1 } },
		});
		await world.bridge.resolveArtistLinks(APPLE_ID, {
			musicBrainzMode: 'when-unbridged',
			allowNameMatch: true,
			artistName: 'Example Artist',
		});
		const scopes = new Set(world.cache.written.map((key) => key.split(':').slice(0, 3).join(':')));
		expect([...scopes].sort()).toEqual([
			'identity:links:v1',
			'identity:mb-artist:v1',
			'identity:name:v1',
			'wikidata:ext:v1',
		]);
	});

	it('logs a warning that names the host of a failed route', async () => {
		const world = createWorld({ [SEARCH]: searchNone() });
		world.musicbrainz.onLookup = () => {
			throw musicBrainzDown();
		};
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		expect(result.status).toBe('failed');
		expect(world.warnings.join('\n')).toContain('musicbrainz.org');

		const wikidataFailure = createWorld({ [SEARCH]: errorBody('internal_api_error_DBQueryError') });
		await wikidataFailure.bridge.resolveArtistLinks(APPLE_ID);
		expect(wikidataFailure.warnings.join('\n')).toContain('www.wikidata.org');
	});
});

describe('resolveArtistLinks: the MusicBrainz modes', () => {
	it('never calls MusicBrainz in the default mode', async () => {
		const world = createWorld({ [SEARCH]: searchNone() });
		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'none' });
		await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'off' });
		expect(world.musicbrainz.lookups).toEqual([]);
	});

	it('rejects with TypeError for a mode that needs a MusicBrainz client the bridge lacks, and for an unknown mode', async () => {
		const world = createWorld({ [SEARCH]: searchNone() }, { musicbrainz: false });
		for (const mode of ['when-unbridged', 'when-unbridged-or-no-mbid'] as const) {
			expect(
				await rejectionOf(world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: mode })),
			).toBeInstanceOf(TypeError);
		}
		expect(
			await rejectionOf(
				world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'always' as 'off' }),
			),
		).toBeInstanceOf(TypeError);
		expect(world.sent).toEqual([]);
		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'none' });
	});

	it('when-unbridged never asks MusicBrainz for an artist Wikidata knows by Apple id, even without a P434', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 3),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		world.musicbrainz.onLookup = () => [MBID_A];
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		expect(result).toMatchObject({
			status: 'found',
			partial: false,
			links: { qid: Q1, mbid: null },
		});
		expect(world.musicbrainz.lookups).toEqual([]);
	});

	it('when-unbridged does not take a named item whose details failed to MusicBrainz', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 3),
			// Both attempts of the first resolve fail; a later read would answer.
			[`sitelinks:${Q1}`]: [
				errorBody('internal_api_error_DBQueryError'),
				errorBody('internal_api_error_DBQueryError'),
				sitelinks(Q1, { en: 'Example Artist' }),
			],
		});
		world.musicbrainz.onLookup = () => [MBID_A];
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' });
		expect(result.status).toBe('failed');
		expect(world.musicbrainz.lookups).toEqual([]);
	});

	it('when-unbridged-or-no-mbid asks MusicBrainz for the MBID of an item without a P434, in one lookup', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 3),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		world.musicbrainz.onLookup = () => [MBID_A];
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, {
			musicBrainzMode: 'when-unbridged-or-no-mbid',
		});
		expect(result).toMatchObject({
			status: 'found',
			partial: false,
			links: { qid: Q1, mbid: MBID_A, matchedBy: 'apple-id' },
		});
		expect(world.musicbrainz.lookups).toHaveLength(1);
		expect(world.musicbrainz.relationReads).toEqual([]);
	});

	it('prefers the item P434 over the MusicBrainz lookup', async () => {
		const bridged = createWorld({
			[SEARCH]: searchHit(Q1, 3),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
			[`claims:${Q1}:P434`]: claimValues('P434', MBID_B),
		});
		bridged.musicbrainz.onLookup = () => [MBID_A];
		const first = await bridged.bridge.resolveArtistLinks(APPLE_ID, {
			musicBrainzMode: 'when-unbridged-or-no-mbid',
		});
		expect(first.links.mbid).toBe(MBID_B);
		expect(bridged.musicbrainz.lookups).toEqual([]);

		const unbridged = createWorld({
			[SEARCH]: searchNone(),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
			[`claims:${Q1}:P434`]: claimValues('P434', 'not-a-uuid', MBID_B),
		});
		unbridged.musicbrainz.onLookup = () => [MBID_A];
		unbridged.musicbrainz.onRelations = () => [wikidataRelation(Q1)];
		const second = await unbridged.bridge.resolveArtistLinks(APPLE_ID, {
			musicBrainzMode: 'when-unbridged',
		});
		expect(second.links).toMatchObject({ qid: Q1, mbid: MBID_B, matchedBy: 'musicbrainz' });
	});

	it('keeps a Wikidata-only miss from pinning "none" for a MusicBrainz-enabled resolve', async () => {
		const world = createWorld({
			[SEARCH]: searchNone(),
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		world.musicbrainz.onLookup = () => [MBID_A];
		world.musicbrainz.onRelations = () => [wikidataRelation(Q1)];

		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'none' });
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged' }),
		).resolves.toMatchObject({ status: 'found', links: { qid: Q1 } });
		// The Wikidata-only entry keeps its own answer.
		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'none' });
		expect(world.count('search:P2850')).toBe(1);
	});
});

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

describe('resolveEntityLinks', () => {
	it('answers the same shape for an item id, without a search', async () => {
		const world = createWorld({
			[`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }),
			[`claims:${Q1}:P571`]: claimValues('P571', { time: '+2001-00-00T00:00:00Z' }),
		});
		const result = await world.bridge.resolveEntityLinks(Q1);
		expect(result).toMatchObject({
			status: 'found',
			partial: false,
			links: {
				qid: Q1,
				activeSince: 2001,
				matchedBy: 'known-qid',
				titles: { en: 'Example Artist' },
			},
		});
		expect(result.correctedQid).toBeUndefined();
		expect(world.count('search:')).toBe(0);
		expect(world.count(`claims:${Q1}:P2031`)).toBe(0);
	});

	it('follows a redirected item to its target and names it as the correction', async () => {
		const world = createWorld({
			[`sitelinks:${Q1}`]: entities({
				[Q2]: { redirects: { from: Q1, to: Q2 }, ...sitelinksOf({ enwiki: 'Example Artist' }) },
			}),
			[`claims:${Q2}:P434`]: claimValues('P434', MBID_A),
		});
		const result = await world.bridge.resolveEntityLinks(Q1);
		expect(result).toMatchObject({
			status: 'found',
			correctedQid: Q2,
			links: { qid: Q2, mbid: MBID_A },
		});
		// The claims were asked under the id as given while the sitelinks were read; the
		// result carries the target's.
		expect(world.count(`claims:${Q2}:P434`)).toBe(1);
	});

	it('rejects anything that is not an item id', async () => {
		const world = createWorld({});
		expect(await rejectionOf(world.bridge.resolveEntityLinks('P434'))).toBeInstanceOf(TypeError);
		expect(world.sent).toEqual([]);
	});
});

describe('createIdentityBridge', () => {
	it('refuses a configuration that cannot work', () => {
		expect(() => createIdentityBridge({} as never)).toThrow(ConfigError);
		const base = createWorld({});
		const invalid: Partial<IdentityBridgeConfig>[] = [
			{ languages: [] },
			{ languages: ['EN'] },
			{ homeWikiByCountry: { Japan: 'ja' } },
			{ homeWikiByCountry: { Q17: 'JA wiki' } },
			{ appleStorefronts: ['usa'] },
			{ ttl: { linksMs: -1 } },
			{ ttl: { nameMatchMs: null as unknown as number } },
			{ ttl: { nameMatchMs: Number.NaN } },
		];
		for (const bridge of invalid) {
			expect(() => createWorld({}, { bridge })).toThrow(ConfigError);
		}
		expect(base.sent).toEqual([]);
	});

	it('stores nothing with `cache: false` and still answers', async () => {
		const world = createWorld(
			{ [SEARCH]: searchNone() },
			{ bridge: { cache: false }, wikidataCache: false },
		);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(world.count('search:')).toBe(2);
		const stored: CachePeek<unknown> | null = await world.cache.peek(`identity:links:v1:x:${APPLE_ID}`);
		expect(stored).toBeNull();
		expect(world.cache.written).toEqual([]);
	});
});
