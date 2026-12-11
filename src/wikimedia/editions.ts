// The Wikipedia editions: the one check of an edition code and THE table of the editions whose
// names differ. Here because `wikimedia` is the lowest module every reader of Wikipedia editions
// (wikidata, wikipedia, identity) shares.

import { ownValueOf } from '../core/internal';

/** The editions a client reads when its configuration names none: the English Wikipedia. */
export const DEFAULT_WIKIPEDIA_EDITIONS: readonly string[] = Object.freeze(['en']);

/** An edition or language code: lower-case letters and digits, groups joined by `-`
 *  (`en`, `zh-min-nan`, `be-x-old`), at most 20 characters. */
const EDITION_CODE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const EDITION_CODE_MAX_LENGTH = 20;

/** Whether `value` has the form of a Wikipedia edition or Wikimedia language code (`en`,
 *  `zh-min-nan`); says nothing about whether that edition exists. */
export function isEditionCode(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.length <= EDITION_CODE_MAX_LENGTH &&
		EDITION_CODE_PATTERN.test(value)
	);
}

/**
 * THE table of Wikipedia editions whose names differ. An edition has three names, and they
 * differ for the editions listed here (a selection of the known cases; an edition missing from
 * it is read as if its three names were one): the SUBDOMAIN (`zh-min-nan.wikipedia.org`: what
 * a title is keyed by, what a host name and a pageview project are built from), the Wikidata
 * SITE ID (`zh_min_nanwiki`: what a sitelink is filed under) and the LANGUAGE CODE of its
 * content (`nan`: what a Wikidata label or a search is asked with). Every module that turns an
 * edition code into a key, a host or a site id reads it from here, so one configured code
 * means the same edition everywhere.
 */

/**
 * What a caller may write for an edition → the edition's subdomain.
 * - `be-x-old`: the Belarusian (Taraškievica) edition is served from `be-tarask.wikipedia.org`.
 * - `nb`: Norwegian Bokmål is written at `no.wikipedia.org`; there is no `nb` subdomain.
 */
const SUBDOMAIN_BY_ALIAS: Readonly<Record<string, string>> = Object.freeze({
	'be-x-old': 'be-tarask',
	nb: 'no',
});

/** Subdomain → site id, for the editions whose site id is not the subdomain with `-` written
 *  as `_`. Per Wikimedia documentation: the Belarusian (Taraškievica) edition keeps the site
 *  id of its former name. */
const SITE_ID_BY_SUBDOMAIN: Readonly<Record<string, string>> = Object.freeze({
	'be-tarask': 'be_x_oldwiki',
});

/**
 * Subdomain → the language code of its content, for the editions where the two differ. The
 * codes are the ones MediaWiki uses for these languages. That each edition is served from the
 * subdomain on the left is unverified against the live API, and so is that Wikidata holds
 * labels under each code on the right; `no` → `nb` and `simple` → `en` are the two this table
 * is certain of.
 */
const LANGUAGE_BY_SUBDOMAIN: Readonly<Record<string, string>> = Object.freeze({
	als: 'gsw',
	bh: 'bho',
	'zh-classical': 'lzh',
	'zh-min-nan': 'nan',
	'zh-yue': 'yue',
	'bat-smg': 'sgs',
	'fiu-vro': 'vro',
	'roa-rup': 'rup',
	no: 'nb',
	simple: 'en',
});

const WIKI_SITE_PATTERN = /^[a-z][a-z0-9_]*wiki$/;

/** Site ids that end in `wiki` and are not a language edition of Wikipedia. */
const NON_LANGUAGE_SITES: ReadonlySet<string> = new Set([
	'commonswiki',
	'specieswiki',
	'metawiki',
	'wikidatawiki',
	'sourceswiki',
	'mediawikiwiki',
	'incubatorwiki',
	'outreachwiki',
	'foundationwiki',
	'wikimaniawiki',
	'wikifunctionswiki',
	'strategywiki',
	'usabilitywiki',
	'testwiki',
	'test2wiki',
	'testwikidatawiki',
	'nostalgiawiki',
	'tenwiki',
	'qualitywiki',
	'loginwiki',
	'votewiki',
	'donatewiki',
	'apiportalwiki',
	'labswiki',
	'labtestwiki',
]);

/**
 * The subdomain of the Wikipedia edition a code names: `be-x-old` → `be-tarask`, `nb` → `no`,
 * every other code as written. The form article titles are keyed by and hosts are built from.
 * No validation: a code that names no edition is returned unchanged.
 */
export function wikipediaEditionSubdomain(edition: string): string {
	return ownValueOf(SUBDOMAIN_BY_ALIAS, edition) ?? edition;
}

/**
 * The language code an edition's content is written in: `zh-min-nan` → `nan`, `no` → `nb`,
 * `simple` → `en`, and the subdomain itself for every edition named after its language. What
 * a Wikidata label or search language is asked with.
 */
export function wikipediaEditionLanguage(edition: string): string {
	const subdomain = wikipediaEditionSubdomain(edition);
	return ownValueOf(LANGUAGE_BY_SUBDOMAIN, subdomain) ?? subdomain;
}

/** The site id of a Wikipedia edition: `en` → `enwiki`, `zh-min-nan` → `zh_min_nanwiki`,
 *  `be-tarask` and `be-x-old` → `be_x_oldwiki`, `nb` and `no` → `nowiki`. */
export function siteIdOfEdition(edition: string): string {
	const subdomain = wikipediaEditionSubdomain(edition);
	return ownValueOf(SITE_ID_BY_SUBDOMAIN, subdomain) ?? `${subdomain.replace(/-/g, '_')}wiki`;
}

/** The edition subdomain behind a site id, or `null` when the site is not a language
 *  Wikipedia (`enwikiquote`, `commonswiki`, `dewikinews`). */
export function editionOfSiteId(siteId: string): string | null {
	if (!WIKI_SITE_PATTERN.test(siteId) || NON_LANGUAGE_SITES.has(siteId)) return null;
	for (const [subdomain, site] of Object.entries(SITE_ID_BY_SUBDOMAIN)) {
		if (site === siteId) return subdomain;
	}
	return siteId.slice(0, -'wiki'.length).replace(/_/g, '-');
}
