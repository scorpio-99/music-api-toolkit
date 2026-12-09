/**
 * Wikipedia editions whose name is not the language code of their content. Three names exist
 * per edition and they differ for exactly these: the SUBDOMAIN (`zh-min-nan.wikipedia.org`,
 * what a title is keyed by and what a URL is built from), the Wikidata site id
 * (`zh_min_nanwiki`, the wikidata client's concern) and the LANGUAGE CODE (`nan`, what a
 * Wikidata label or a search language is asked with).
 */

/**
 * What a caller may write for an edition → the edition's subdomain.
 * - `be-x-old`: the Belarusian (Taraškievica) edition was moved to `be-tarask.wikipedia.org`;
 *   its sitelink still carries the old name (`be_x_oldwiki`), and the wikidata client keys
 *   its title as `be-tarask`.
 * - `nb`: Norwegian Bokmål is written at `no.wikipedia.org`; there is no `nb` subdomain.
 */
const EDITION_BY_ALIAS: Readonly<Record<string, string>> = Object.freeze({
	'be-x-old': 'be-tarask',
	nb: 'no',
});

/**
 * Edition subdomain → the language code of its content, for the editions where the two differ.
 * The codes are the ones MediaWiki uses for these languages. That each edition is still
 * served from the subdomain on the left (none of them moved the way `be-x-old` did) is
 * unverified against the live API, and so is that Wikidata holds labels under each code on
 * the right; `no` → `nb` and `simple` → `en` are the two this table is certain of.
 */
const LANGUAGE_BY_EDITION: Readonly<Record<string, string>> = Object.freeze({
	'zh-classical': 'lzh',
	'zh-min-nan': 'nan',
	'zh-yue': 'yue',
	'bat-smg': 'sgs',
	'fiu-vro': 'vro',
	'roa-rup': 'rup',
	no: 'nb',
	simple: 'en',
});

/** The subdomain of the edition a configured code names: `be-x-old` → `be-tarask`,
 *  `nb` → `no`, every other code as written. */
export function editionSubdomain(edition: string): string {
	return Object.prototype.hasOwnProperty.call(EDITION_BY_ALIAS, edition)
		? (EDITION_BY_ALIAS[edition] as string)
		: edition;
}

/** The language code an edition's content is written in: `zh-min-nan` → `nan`, `no` → `nb`,
 *  `simple` → `en`, and the subdomain itself for every edition named after its language. */
export function languageOfEdition(edition: string): string {
	const subdomain = editionSubdomain(edition);
	return Object.prototype.hasOwnProperty.call(LANGUAGE_BY_EDITION, subdomain)
		? (LANGUAGE_BY_EDITION[subdomain] as string)
		: subdomain;
}
