import { ConfigError, resolveCache, resolveStaleOnError, safeLogger } from '../core/internal';
import { isWikidataQid } from '../wikidata/index';
import { wikipediaEditionLanguage, wikipediaEditionSubdomain } from '../wikimedia/index';
import { DEFAULT_IDENTITY_APPLE_STOREFRONTS, assertAppleArtistId } from './apple-urls';
import { getArticleTitles } from './articles';
import { APPLE_ARTIST_ID_PROPERTY, readOptionsOf, type IdentityContext } from './context';
import { disambiguateIdentitySameNameWith } from './disambiguation';
import { DEFAULT_IDENTITY_HOME_WIKI_BY_COUNTRY } from './home-wiki';
import { configTag, storefrontTag } from './keys';
import { resolveArtistLinks, resolveEntityLinks } from './resolve';
import type { IdentityBridge, IdentityBridgeConfig, IdentityReadOptions } from './types';

const DEFAULT_LANGUAGES: readonly string[] = ['en'];
const DEFAULT_LINKS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_NAME_MATCH_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_STALE_MS = 30 * 24 * 60 * 60 * 1000;

const EDITION_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const STOREFRONT_PATTERN = /^[a-z]{2}$/;

function configError(message: string): ConfigError {
	return new ConfigError(`identity: ${message}`, { provider: 'identity' });
}

function fail(message: string): never {
	throw configError(message);
}

const CONFIG_FIELDS: readonly string[] = [
	'wikidata',
	'musicbrainz',
	'cache',
	'logger',
	'languages',
	'homeWikiByCountry',
	'appleStorefronts',
	'ttl',
	'staleOnError',
];
const TTL_FIELDS: readonly string[] = ['linksMs', 'nameMatchMs', 'maxStaleMs'];

/** An option under a name the bridge does not read is a mistake the caller cannot see: the
 *  default would apply without a word. */
function assertKnownFields(where: string, value: object, known: readonly string[]): void {
	for (const field of Object.keys(value)) {
		if (!known.includes(field)) {
			fail(`unknown option \`${where}${field}\`; the options are ${known.join(', ')}.`);
		}
	}
}

/** `value` when it is an object, `undefined` when it is left out; anything else is refused. */
function optionalObject<T extends object>(
	name: string,
	value: T | undefined,
	known: readonly string[],
): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		fail(`\`${name}\` must be an object.`);
	}
	assertKnownFields(`${name}.`, value, known);
	return value;
}

function isEdition(value: unknown): value is string {
	return typeof value === 'string' && EDITION_PATTERN.test(value);
}

function resolveLanguages(languages: readonly string[] | undefined): readonly string[] {
	if (languages === undefined) return DEFAULT_LANGUAGES;
	if (!Array.isArray(languages) || languages.length === 0 || !languages.every(isEdition)) {
		throw configError(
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
	if (table === undefined) return DEFAULT_IDENTITY_HOME_WIKI_BY_COUNTRY;
	if (typeof table !== 'object' || table === null) {
		throw configError('`homeWikiByCountry` must be a table of country item → edition, or `false`.');
	}
	const copy: Record<string, string> = {};
	for (const [country, edition] of Object.entries(table)) {
		if (!isWikidataQid(country) || !isEdition(edition)) {
			throw configError(
				`\`homeWikiByCountry\` maps a country item id to an edition code; got ${country} → ${String(edition)}.`,
			);
		}
		copy[country] = wikipediaEditionSubdomain(edition);
	}
	return copy;
}

function resolveStorefronts(storefronts: readonly string[] | undefined): readonly string[] {
	if (storefronts === undefined) return DEFAULT_IDENTITY_APPLE_STOREFRONTS;
	const valid =
		Array.isArray(storefronts) &&
		storefronts.length > 0 &&
		storefronts.every(
			(storefront) => typeof storefront === 'string' && STOREFRONT_PATTERN.test(storefront),
		);
	if (!valid) {
		throw configError('`appleStorefronts` must be a non-empty array of two-letter storefront codes.');
	}
	return [...new Set(storefronts as readonly string[])];
}

function resolveTtl(name: string, value: number | undefined, fallback: number): number {
	const ttl = value ?? fallback;
	if (!Number.isFinite(ttl) || ttl <= 0) {
		throw configError(`\`ttl.${name}\` must be a positive number, got ${String(ttl)}.`);
	}
	return ttl;
}

function resolveMaxStale(value: number | undefined): number {
	const maxStaleMs = value ?? DEFAULT_MAX_STALE_MS;
	if (!Number.isFinite(maxStaleMs) || maxStaleMs < 0) {
		throw configError(`\`ttl.maxStaleMs\` must be a non-negative number, got ${String(maxStaleMs)}.`);
	}
	return maxStaleMs;
}

/**
 * The id-first bridge: from an Apple Music artist id to the Wikidata item, the MusicBrainz
 * artist id and the Wikipedia article titles, by identifiers only — never by name, so two
 * artists with one name can never share a biography or a number. It composes the injected
 * clients and sends no request of its own.
 */
export function createIdentityBridge(config: IdentityBridgeConfig): IdentityBridge {
	const wikidata = config?.wikidata;
	if (typeof wikidata?.findEntityByExternalId !== 'function') {
		throw configError('`wikidata` is required: pass the client from `createWikidataClient`.');
	}
	assertKnownFields('', config, CONFIG_FIELDS);
	const { musicbrainz } = config;
	if (
		musicbrainz !== undefined &&
		(typeof musicbrainz?.findArtistIdsByUrls !== 'function' ||
			typeof musicbrainz.getArtistUrlRelations !== 'function')
	) {
		throw configError('`musicbrainz` must be the client from `createMusicBrainzClient`, or left out.');
	}
	const ttl = optionalObject('ttl', config.ttl, TTL_FIELDS);
	const languages = resolveLanguages(config.languages);
	const homeWikiByCountry = resolveHomeWikis(config.homeWikiByCountry);
	const appleStorefronts = resolveStorefronts(config.appleStorefronts);
	const maxStaleMs = resolveMaxStale(ttl?.maxStaleMs);

	const context: IdentityContext = {
		wikidata,
		musicbrainz,
		// The default cache keeps a copy as long as a stale answer may use it, and no longer.
		cache: resolveCache(config.cache, 'identity', { maxStaleMs }),
		logger: safeLogger(config.logger),
		languages,
		labelLanguages: [...new Set(languages.map(wikipediaEditionLanguage))],
		homeWikiByCountry,
		sitelinkLanguages: [...new Set([...languages, ...Object.values(homeWikiByCountry)])],
		appleStorefronts,
		linksTtlMs: resolveTtl('linksMs', ttl?.linksMs, DEFAULT_LINKS_TTL_MS),
		nameMatchTtlMs: resolveTtl('nameMatchMs', ttl?.nameMatchMs, DEFAULT_NAME_MATCH_TTL_MS),
		maxStaleMs,
		staleOnError: resolveStaleOnError(config.staleOnError, 'reads', 'identity'),
		configTag: configTag(languages, homeWikiByCountry),
		storefrontTag: storefrontTag(appleStorefronts),
	};

	return {
		resolveArtistLinks: async (appleArtistId, options) =>
			resolveArtistLinks(context, appleArtistId, options),
		resolveEntityLinks: async (qid, options) => resolveEntityLinks(context, qid, readOptionsOf(options)),
		getArticleTitles: async (
			appleArtistId: string | number | null,
			options?: IdentityReadOptions & { knownQid?: string | null },
		) => getArticleTitles(context, appleArtistId, options),
		findEntityByAppleId: async (appleArtistId, options) =>
			wikidata.findEntityByExternalId(
				APPLE_ARTIST_ID_PROPERTY,
				assertAppleArtistId(appleArtistId),
				readOptionsOf(options),
			),
		// Wikidata only: one cached search per entry, with the call's priority, refresh, queue
		// bound and one ticket for the whole list.
		disambiguateSameName: async (artists, options) => {
			const read = readOptionsOf(options);
			return disambiguateIdentitySameNameWith(
				artists,
				async (appleArtistId) =>
					wikidata.findEntityByExternalId(
						APPLE_ARTIST_ID_PROPERTY,
						assertAppleArtistId(appleArtistId),
						read,
					),
				options,
			);
		},
	};
}
