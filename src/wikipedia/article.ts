import { wikipediaEditionSubdomain } from '../wikimedia/index';
import type { WikipediaArticle } from './types';

const LANG_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const LANG_MAX_LENGTH = 20;
/** `|` is the Action API's multi-value separator: a title carrying it would query several
 *  pages. The others cannot occur in a title, and a control character never belongs in a
 *  request. */
// eslint-disable-next-line no-control-regex
const TITLE_FORBIDDEN = /[|#<>[\]{}\u0000-\u001f\u007f]/;

/**
 * The edition's subdomain for a checked edition code. It becomes part of a host name and of a
 * pageview project, so nothing but the code form passes. Uppercase and a Wikidata site id
 * (`be_x_oldwiki`) are rejected rather than repaired: both are a caller bug worth surfacing.
 * The two codes that name an edition served elsewhere are read through the shared edition
 * table (`be-x-old` → `be-tarask`, `nb` → `no`): there is no host under the code as written.
 */
export function editionOf(lang: string): string {
	if (typeof lang !== 'string' || lang.length > LANG_MAX_LENGTH || !LANG_PATTERN.test(lang)) {
		throw new TypeError(
			`wikipedia: invalid language code ${JSON.stringify(lang)}: expected an edition subdomain such as "en" or "zh-min-nan".`,
		);
	}
	return wikipediaEditionSubdomain(lang);
}

/** Left-to-right and right-to-left marks and the bidi embedding and override controls: invisible,
 *  common around an RTL title after copy and paste, and never part of a title. */
const BIDI_CONTROLS = /[\u200e\u200f\u202a-\u202e]/g;
/** A UTF-16 surrogate that is not part of a pair. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?:^|[^\ud800-\udbff])[\udc00-\udfff]/;

/** The title in its space form, trimmed, in Unicode NFC and without bidi controls: the form
 *  MediaWiki stores a title in. The pageview endpoint does not normalise, so "Cafe\u0301"
 *  and "Caf\u00e9" would otherwise be two articles, and the decomposed one has no views.
 *  Underscores and spaces are equivalent in a title; the space form is the one cache keys use. */
export function normalizeTitle(title: string): string {
	if (typeof title !== 'string') {
		throw new TypeError('wikipedia: an article title must be a string.');
	}
	if (LONE_SURROGATE.test(title)) {
		throw new TypeError('wikipedia: an article title must be valid UTF-16 text.');
	}
	const normalized = title.normalize('NFC').replace(BIDI_CONTROLS, '').replace(/_/g, ' ').trim();
	if (normalized === '') throw new TypeError('wikipedia: an article title must not be empty.');
	if (TITLE_FORBIDDEN.test(normalized)) {
		throw new TypeError(
			`wikipedia: invalid article title ${JSON.stringify(title)}: it contains a character no title can carry.`,
		);
	}
	return normalized;
}

/** The article under its edition's subdomain, with a normalised title. */
export function normalizeArticle(article: WikipediaArticle): WikipediaArticle {
	if (typeof article !== 'object' || article === null) {
		throw new TypeError('wikipedia: an article is an object of `lang` and `title`.');
	}
	return { lang: editionOf(article.lang), title: normalizeTitle(article.title) };
}

/** Identity of an article inside one call: same edition, same normalised title. */
export function articleId(article: WikipediaArticle): string {
	return `${article.lang}:${article.title}`;
}

/**
 * The canonical article URL, for an attribution link.
 * Spaces become underscores; "/" and ":" stay readable, everything else is percent-encoded.
 * The host is the edition's subdomain: `be-x-old` gives `be-tarask.wikipedia.org`, `nb` gives
 * `no.wikipedia.org`. Throws `TypeError` for an invalid language code or an empty title.
 */
export function wikipediaArticleUrl(lang: string, title: string): string {
	const path = encodeURIComponent(normalizeTitle(title).replace(/ /g, '_'))
		.replace(/%2F/g, '/')
		.replace(/%3A/g, ':');
	return `https://${editionOf(lang)}.wikipedia.org/wiki/${path}`;
}

/** The title as ONE path segment of the pageview endpoint. Unlike in `wikipediaArticleUrl` the slash is
 *  escaped: a raw one would split the path ("AC/DC" must travel as "AC%2FDC"). Expects a
 *  normalised title. */
export function pageviewTitleSegment(title: string): string {
	return encodeURIComponent(title.replace(/ /g, '_'));
}
