const QID_PATTERN = /^Q[1-9]\d*$/;
const PROPERTY_PATTERN = /^P[1-9]\d*$/;
const EXTERNAL_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const LANGUAGE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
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

/** Editions whose site id is not their subdomain with `-` written as `_`. Per Wikimedia
 *  documentation: the Belarusian (Taraškievica) edition keeps the site id of its old name. */
const SUBDOMAIN_BY_SITE: Readonly<Record<string, string>> = { be_x_oldwiki: 'be-tarask' };
const SITE_BY_SUBDOMAIN: Readonly<Record<string, string>> = {
	'be-tarask': 'be_x_oldwiki',
	'be-x-old': 'be_x_oldwiki',
};

/** A Wikidata item id: `Q` and a positive number without leading zeros. */
export function isQid(value: unknown): value is string {
	return typeof value === 'string' && QID_PATTERN.test(value);
}

export function assertQid(value: unknown): asserts value is string {
	if (!isQid(value)) throw new TypeError('Expected a Wikidata item id such as "Q42".');
}

export function assertProperty(value: unknown): asserts value is string {
	if (typeof value !== 'string' || !PROPERTY_PATTERN.test(value)) {
		throw new TypeError('Expected a Wikidata property id such as "P434".');
	}
}

/** The value of an external-id statement becomes part of a search query: only characters
 *  that cannot end the term or start another one pass. */
export function assertExternalIdValue(value: unknown): asserts value is string {
	if (typeof value !== 'string' || !EXTERNAL_ID_PATTERN.test(value)) {
		throw new TypeError('An external id may only contain letters, digits, ".", "_", ":" and "-".');
	}
}

export function assertLanguage(value: unknown): asserts value is string {
	if (typeof value !== 'string' || !LANGUAGE_PATTERN.test(value)) {
		throw new TypeError('Expected a lower-case language code such as "en" or "zh-min-nan".');
	}
}

/** The site id of a Wikipedia edition, from its subdomain: `en` → `enwiki`,
 *  `zh-min-nan` → `zh_min_nanwiki`. */
export function siteIdOfEdition(edition: string): string {
	return SITE_BY_SUBDOMAIN[edition] ?? `${edition.replace(/-/g, '_')}wiki`;
}

/** The edition subdomain behind a site id, or `null` when the site is not a language
 *  Wikipedia (`enwikiquote`, `commonswiki`, `dewikinews`). */
export function editionOfSiteId(siteId: string): string | null {
	if (!WIKI_SITE_PATTERN.test(siteId) || NON_LANGUAGE_SITES.has(siteId)) return null;
	return SUBDOMAIN_BY_SITE[siteId] ?? siteId.slice(0, -'wiki'.length).replace(/_/g, '-');
}
