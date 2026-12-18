import { hasOwn, ownValueOf, wrapWithStaleOnError } from '../core/internal';
import { wikipediaEditionSubdomain } from '../wikimedia/index';
import { editionOf, normalizeTitle, wikipediaArticleUrl } from './article';
import { mergeRules } from './cleanup-presets';
import {
	WIKIPEDIA_PROVIDER,
	callReadOf,
	malformedAnswer,
	type WikipediaCallRead,
	type WikipediaContext,
} from './context';
import { cleanWikipediaBiographyExtract } from './extract-cleanup';
import { extractKey } from './keys';
import { WIKIPEDIA_TEXT_LICENSE } from './licenses';
import type {
	WikipediaArticle,
	WikipediaBiography,
	WikipediaBiographyCleanupRules,
	WikipediaBiographyRequest,
	WikipediaReadOptions,
} from './types';

/**
 * What the cache holds per article: the RAW extract under the page's canonical title, or
 * `null` for "no article to read here" (missing, invalid title, disambiguation page).
 *
 * Raw, not cleaned: the cleaned text depends on rules that include functions, which cannot be
 * part of a key, and a stored cleaned text would keep being served after the rules changed.
 * `null` for the miss, not a marker object: a cache never answers a failed request from a
 * stored `null`.
 */
type ExtractRecord = { title: string; html: string } | null;

interface ExtractPage {
	title?: unknown;
	extract?: unknown;
	missing?: unknown;
	invalid?: unknown;
	pageprops?: unknown;
}

interface ExtractResponse {
	query?: { pages?: unknown; interwiki?: unknown };
}

function flagged(page: ExtractPage, flag: 'missing' | 'invalid'): boolean {
	// `formatversion=2` sends `true`; the older format marks the same with an empty string.
	return hasOwn(page, flag) && page[flag] !== false;
}

async function fetchExtract(
	context: WikipediaContext,
	article: WikipediaArticle,
	call: WikipediaCallRead,
): Promise<ExtractRecord> {
	const { maxChars, introOnly } = context.biography;
	// HTML, never `explaintext` (see the clean-up). One title per request: a whole-article
	// extract is limited to one page anyway. `ppprop=disambiguation` rides along and makes
	// the page kind a structural fact instead of a guess from the text. The response shape of
	// `formatversion=2` and the `disambiguation` page property are per MediaWiki
	// documentation.
	const params: Record<string, string> = {
		action: 'query',
		prop: 'extracts|pageprops',
		ppprop: 'disambiguation',
		exchars: String(maxChars),
		redirects: '1',
		titles: article.title,
		formatversion: '2',
	};
	if (introOnly) params.exintro = '1';

	const host = `${article.language}.wikipedia.org`;
	const data = await context.wikimedia.action<ExtractResponse | null>(host, params, call.request);

	// An answer without a page entry says nothing about the article. Read as "no biography"
	// it would be cached and blank the text for the whole TTL.
	const pages: unknown = data?.query?.pages;
	// A title with an interwiki prefix ("de:Foo") names a page on another wiki: the answer
	// lists it under `interwiki` and has no page entry. Like an invalid title, no article here.
	const interwiki: unknown = data?.query?.interwiki;
	if (pages === undefined && Array.isArray(interwiki) && interwiki.length > 0) {
		context.logger.warn('wikipedia: the title links to another wiki', { ...article });
		return null;
	}
	const list: unknown[] = Array.isArray(pages)
		? pages
		: typeof pages === 'object' && pages !== null
			? Object.values(pages)
			: [];
	const page = list[0] as ExtractPage | undefined;
	if (typeof page !== 'object' || page === null) {
		throw malformedAnswer(`${host} answered without a page entry`, `https://${host}/w/api.php`);
	}

	if (flagged(page, 'invalid')) {
		context.logger.warn('wikipedia: the edition calls the title invalid', { ...article });
		return null;
	}
	if (flagged(page, 'missing')) {
		context.logger.debug('wikipedia: no article under this title', { ...article });
		return null;
	}
	// Read after redirects, so a redirect that lands on a disambiguation page is caught too.
	if (
		typeof page.pageprops === 'object' &&
		page.pageprops !== null &&
		hasOwn(page.pageprops, 'disambiguation')
	) {
		context.logger.debug('wikipedia: the title is a disambiguation page', { ...article });
		return null;
	}
	let title = article.title;
	if (typeof page.title === 'string' && page.title !== '') {
		try {
			title = normalizeTitle(page.title);
		} catch {
			// Its `TypeError` is for a caller's title. Stored, a title no URL can be built from
			// would fail every read for the lifetime of the entry.
			throw malformedAnswer(`${host} answered with an unusable title`, `https://${host}/w/api.php`);
		}
	}
	return {
		title,
		html: typeof page.extract === 'string' ? page.extract : '',
	};
}

function readExtract(
	context: WikipediaContext,
	article: WikipediaArticle,
	call: WikipediaCallRead,
): Promise<ExtractRecord> {
	const { ttl, biography } = context;
	return wrapWithStaleOnError<ExtractRecord>(
		context.cache,
		extractKey(article.language, article.title, biography.maxChars, biography.introOnly),
		ttl.biographyMs,
		() => fetchExtract(context, article, call),
		{
			refresh: call.refresh,
			ttlFor: (record) =>
				record === null || record.html === '' ? ttl.biographyMissMs : ttl.biographyMs,
			// By default a failed read rejects, with or without `refresh`: an old text handed
			// out in place of the failure could not be told from a current one.
			staleOnError: context.staleOnError,
			provider: WIKIPEDIA_PROVIDER,
			kind: 'biography',
			maxStaleMs: ttl.maxStaleMs,
			isMiss: (record) => record === null || record.html === '',
			onStale: context.onStale,
		},
	);
}

interface Candidate {
	article: WikipediaArticle;
	requestedTitle: string;
}

/**
 * The title of one edition in a caller's table. A table from Wikidata sitelinks is keyed by
 * subdomain (`no`, `be-tarask`); one written by hand may use the other code of the same
 * edition (`nb`, `be-x-old`). The subdomain key wins. Own entries only: "constructor" is a
 * well-formed language code.
 */
function titleOf(titles: Readonly<Record<string, string>>, edition: string): string | undefined {
	if (hasOwn(titles, edition)) return titles[edition];
	for (const key of Object.keys(titles)) {
		if (key !== edition && wikipediaEditionSubdomain(key) === edition) return titles[key];
	}
	return undefined;
}

/** The articles to try, in order. Everything is validated here, before the first request. */
function candidatesOf(context: WikipediaContext, request: WikipediaBiographyRequest): Candidate[] {
	if (typeof request !== 'object' || request === null) {
		throw new TypeError('wikipedia: a biography request is an article or an object of `titles`.');
	}
	if (!('titles' in request)) {
		return [
			{
				article: { language: editionOf(request.language), title: normalizeTitle(request.title) },
				requestedTitle: request.title,
			},
		];
	}
	const { titles } = request;
	if (typeof titles !== 'object' || titles === null) {
		throw new TypeError('wikipedia: `titles` is an object of titles by language code.');
	}
	if (request.languages !== undefined && !Array.isArray(request.languages)) {
		// A string would be walked letter by letter: `'en'` as the editions "e" and "n".
		throw new TypeError('wikipedia: `languages` is an array of edition codes.');
	}
	const candidates: Candidate[] = [];
	const seen = new Set<string>();
	const languages: readonly unknown[] = request.languages ?? context.languages;
	for (const code of languages) {
		const language = editionOf(code as string);
		if (seen.has(language)) continue;
		seen.add(language);
		const title = titleOf(titles, language);
		if (title === undefined || title === null) continue;
		candidates.push({ article: { language, title: normalizeTitle(title) }, requestedTitle: title });
	}
	return candidates;
}

function rulesFor(context: WikipediaContext, language: string): WikipediaBiographyCleanupRules {
	const { cleanup } = context.biography;
	return mergeRules([ownValueOf(cleanup, '*'), ownValueOf(cleanup, language)]);
}

/**
 * The rules of one edition with the caller's `transform` behind a guard: a transform that
 * throws, or returns something other than a string, leaves the text as the built-in steps
 * made it and is reported, instead of failing every biography read of that edition.
 */
function guardedRules(context: WikipediaContext, article: WikipediaArticle): WikipediaBiographyCleanupRules {
	const rules = rulesFor(context, article.language);
	const { transform } = rules;
	if (transform === undefined) return rules;
	return {
		...rules,
		transform: function guardedTransform(text, canonical) {
			try {
				const result: unknown = transform(text, canonical);
				if (typeof result === 'string') return result;
				context.logger.warn(
					'wikipedia: `cleanup.transform` returned no string; text left as it was',
					{
						...canonical,
					},
				);
			} catch (error) {
				context.logger.warn('wikipedia: `cleanup.transform` threw; text left as it was', {
					...canonical,
					error,
				});
			}
			return text;
		},
	};
}

export async function getBiography(
	context: WikipediaContext,
	request: WikipediaBiographyRequest,
	options?: WikipediaReadOptions,
): Promise<WikipediaBiography | null> {
	const {
		minLength,
		preferredLength,
		minLengthAfterSentenceTrim,
		sentenceTerminators,
		closingMarks,
		introOnly,
	} = context.biography;
	let best: WikipediaBiography | null = null;
	const candidates = candidatesOf(context, request);
	// One ticket for every language the call tries: it keeps its place between them.
	const call = callReadOf(options);

	for (const { article, requestedTitle } of candidates) {
		// A failure here rejects the whole call. Going on to the next language instead would
		// make the answer depend on which request happened to fail.
		const record = await readExtract(context, article, call);
		if (record === null) continue;

		const canonical: WikipediaArticle = { language: article.language, title: record.title };
		const { text, truncated } = cleanWikipediaBiographyExtract(record.html, {
			rules: guardedRules(context, article),
			article: canonical,
			minLengthAfterSentenceTrim,
			sentenceTerminators,
			closingMarks,
		});
		// Second line behind the page property: stubs, shell pages and set-index pages on
		// editions that do not mark them. An empty text is no biography under any `minLength`,
		// 0 included.
		if (text === '' || text.length < minLength) continue;

		const biography: WikipediaBiography = {
			text,
			language: article.language,
			title: record.title,
			requestedTitle,
			attribution: {
				source: 'Wikipedia',
				// From the canonical title: a sitelink can lag behind a page move, and the
				// link must point at the article the text came from.
				articleUrl: wikipediaArticleUrl(article.language, record.title),
				license: WIKIPEDIA_TEXT_LICENSE,
				modified: true,
				// A lead section is a part of the article even when nothing was cut from it.
				truncated: truncated || introOnly,
			},
		};
		if (text.length >= preferredLength) return biography;
		// Strictly longer: on equal length the earlier language keeps its place.
		if (best === null || text.length > best.text.length) best = biography;
	}
	return best;
}
