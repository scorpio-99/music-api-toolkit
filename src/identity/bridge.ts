import {
	DAY_MS,
	HOUR_MS,
	assertKnownFields,
	configFailure,
	loggerOption,
	nonNegativeNumber,
	optionalObject,
	orDefault,
	resolveCache,
	resolveStaleOnError,
	safeLogger,
	type Fail,
} from '../core/internal';
import { isWikidataQid } from '../wikidata/index';
import { isEditionCode, wikipediaEditionLanguage, wikipediaEditionSubdomain } from '../wikimedia/internal';
import { IDENTITY_DEFAULT_APPLE_STOREFRONTS, assertAppleArtistId } from './apple-urls';
import { getArticleTitles, getEntityArticleTitles } from './articles';
import {
	APPLE_ARTIST_ID_PROPERTY,
	IDENTITY_PROVIDER,
	callReadOf,
	partsReadOf,
	type IdentityContext,
} from './context';
import { BRIDGE_SAME_NAME_FIELDS, assertSameNameOptions, disambiguateWith } from './disambiguation';
import { IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY } from './home-wiki';
import { configTag, storefrontTag } from './keys';
import { resolveArtistLinks, resolveEntityLinks } from './resolve';
import type { IdentityBridge, IdentityBridgeConfig } from './types';

const DEFAULT_LANGUAGES: readonly string[] = ['en'];
const DEFAULT_LINKS_TTL_MS = 7 * DAY_MS;
const DEFAULT_NAME_MATCH_TTL_MS = 24 * HOUR_MS;
const DEFAULT_MAX_STALE_MS = 30 * DAY_MS;

const STOREFRONT_PATTERN = /^[a-z]{2}$/;

const fail: Fail = configFailure(IDENTITY_PROVIDER);

const CONFIG_FIELDS: readonly string[] = [
	'wikidata',
	'musicBrainz',
	'cache',
	'logger',
	'languages',
	'homeWikiByCountry',
	'appleStorefronts',
	'ttl',
	'staleOnError',
	'onStale',
];
const TTL_FIELDS: readonly string[] = ['linksMs', 'nameMatchMs', 'maxStaleMs'];

function resolveLanguages(languages: readonly string[] | undefined): readonly string[] {
	if (languages === undefined) return DEFAULT_LANGUAGES;
	if (!Array.isArray(languages) || languages.length === 0 || !languages.every(isEditionCode)) {
		fail(
			'`languages` must be a non-empty array of Wikipedia edition codes such as "en" or "zh-min-nan".',
		);
	}
	// By subdomain: a title is keyed by it and a URL is built from it, whatever older or
	// language-code name the caller wrote.
	return [...new Set((languages as readonly string[]).map(wikipediaEditionSubdomain))];
}

function resolveHomeWikis(
	table: Readonly<Record<string, string>> | false | undefined,
): Readonly<Record<string, string>> {
	if (table === false) return {};
	if (table === undefined) return IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY;
	if (typeof table !== 'object' || table === null) {
		fail('`homeWikiByCountry` must be a table of country item → edition, or `false`.');
	}
	const copy: Record<string, string> = {};
	for (const [country, edition] of Object.entries(table)) {
		if (!isWikidataQid(country) || !isEditionCode(edition)) {
			fail(
				`\`homeWikiByCountry\` maps a country item id to an edition code; got ${country} → ${String(edition)}.`,
			);
		}
		copy[country] = wikipediaEditionSubdomain(edition);
	}
	return copy;
}

function resolveStorefronts(storefronts: readonly string[] | undefined): readonly string[] {
	if (storefronts === undefined) return IDENTITY_DEFAULT_APPLE_STOREFRONTS;
	const valid =
		Array.isArray(storefronts) &&
		storefronts.length > 0 &&
		storefronts.every(
			(storefront) => typeof storefront === 'string' && STOREFRONT_PATTERN.test(storefront),
		);
	if (!valid) fail('`appleStorefronts` must be a non-empty array of two-letter storefront codes.');
	return [...new Set(storefronts as readonly string[])];
}

/** A lifetime of `ttl`: its default when left out, else a non-negative number. */
function resolveTtl(name: string, value: number | null | undefined, fallback: number): number {
	return nonNegativeNumber(fail, `ttl.${name}`, orDefault(fail, `ttl.${name}`, value, fallback));
}

/**
 * The id-first bridge: from an Apple Music artist id to the Wikidata item, the MusicBrainz
 * artist id and the Wikipedia article titles, by identifiers only — never by name, so two
 * artists with one name can never share a biography or a number. It composes the injected
 * clients and sends no request of its own.
 */
export function createIdentityBridge(config: IdentityBridgeConfig): IdentityBridge {
	const wikidata = (config as Partial<IdentityBridgeConfig> | null | undefined)?.wikidata;
	if (typeof wikidata?.findEntityByExternalId !== 'function') {
		fail('`wikidata` is required: pass the client from `createWikidataClient`.');
	}
	assertKnownFields(fail, '', config, CONFIG_FIELDS);
	const { musicBrainz } = config;
	if (
		musicBrainz !== undefined &&
		(typeof musicBrainz?.findArtistIdsByUrls !== 'function' ||
			typeof musicBrainz.getArtistUrlRelations !== 'function')
	) {
		fail('`musicBrainz` must be the client from `createMusicBrainzClient`, or left out.');
	}
	if (config.onStale !== undefined && typeof config.onStale !== 'function') {
		fail('`onStale` must be a function.');
	}
	const ttl = optionalObject(fail, 'ttl', config.ttl, TTL_FIELDS);
	const languages = resolveLanguages(config.languages);
	const homeWikiByCountry = resolveHomeWikis(config.homeWikiByCountry);
	const appleStorefronts = resolveStorefronts(config.appleStorefronts);
	const maxStaleMs = resolveTtl('maxStaleMs', ttl?.maxStaleMs, DEFAULT_MAX_STALE_MS);

	const context: IdentityContext = {
		wikidata,
		musicBrainz,
		// The default cache keeps a copy as long as a stale answer may use it, and no longer.
		cache: resolveCache(config.cache, IDENTITY_PROVIDER, { maxStaleMs }),
		logger: safeLogger(loggerOption(fail, config.logger)),
		languages,
		labelLanguages: [...new Set(languages.map(wikipediaEditionLanguage))],
		homeWikiByCountry,
		sitelinkLanguages: [...new Set([...languages, ...Object.values(homeWikiByCountry)])],
		appleStorefronts,
		linksTtlMs: resolveTtl('linksMs', ttl?.linksMs, DEFAULT_LINKS_TTL_MS),
		nameMatchTtlMs: resolveTtl('nameMatchMs', ttl?.nameMatchMs, DEFAULT_NAME_MATCH_TTL_MS),
		maxStaleMs,
		staleOnError: resolveStaleOnError(config.staleOnError, 'reads', IDENTITY_PROVIDER),
		onStale: config.onStale,
		configTag: configTag(languages, homeWikiByCountry),
		storefrontTag: storefrontTag(appleStorefronts),
	};

	return {
		resolveArtistLinks: async (appleArtistId, options) =>
			resolveArtistLinks(context, appleArtistId, options),
		resolveEntityLinks: async (qid, options) => resolveEntityLinks(context, qid, partsReadOf(options)),
		getArticleTitles: async (appleArtistId, options) => getArticleTitles(context, appleArtistId, options),
		getEntityArticleTitles: async (qid, options) => getEntityArticleTitles(context, qid, options),
		// A single read handed through: the Wikidata client's own `staleOnError` applies.
		findEntityByAppleId: async (appleArtistId, options) =>
			wikidata.findEntityByExternalId(
				APPLE_ARTIST_ID_PROPERTY,
				assertAppleArtistId(appleArtistId),
				callReadOf(options),
			),
		// Wikidata only: one cached search per entry, with the call's priority, refresh, queue
		// bound and one ticket for the whole list.
		disambiguateSameName: async (artists, options) => {
			assertSameNameOptions(options, BRIDGE_SAME_NAME_FIELDS);
			const read = callReadOf(options);
			return disambiguateWith(
				artists,
				async (appleArtistId) =>
					wikidata.findEntityByExternalId(
						APPLE_ARTIST_ID_PROPERTY,
						assertAppleArtistId(appleArtistId),
						read,
					),
				options?.dropUnresolved,
			);
		},
	};
}
