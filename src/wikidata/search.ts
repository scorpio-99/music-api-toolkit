import { deepFreeze, sleep } from '../core/index';
import { WikimediaApiError } from '../wikimedia/index';
import { WIKIDATA_HOST, cachedRead, requestOptions, type WikidataContext } from './context';
import { WikidataResponseError } from './errors';
import { assertExternalIdValue, assertLanguage, assertProperty, isWikidataQid } from './ids';
import { externalIdKey } from './keys';
import type { WikidataEntitySearchCandidate, WikidataExternalIdMatch, WikidataReadOptions } from './types';

/** The search backend's "busy right now, not broken". */
const SEARCH_BUSY_CODE = 'cirrussearch-too-busy-error';
const SEARCH_BUSY_RETRIES = 2;
const SEARCH_BUSY_PAUSE_MIN_MS = 300;
const SEARCH_BUSY_PAUSE_MAX_MS = 900;

const DEFAULT_SEARCH_LIMIT = 7;
/** Per MediaWiki documentation: the most `wbsearchentities` returns to an anonymous client. */
const MAX_SEARCH_LIMIT = 50;

/**
 * An Action read against the search backend. That pool answers a few percent of calls "too
 * busy", in bursts: those, and only those, are asked again, at most twice, after a RANDOM
 * pause — a fixed one would send the whole burst again as one. A rate-limit answer is not
 * among them: it pauses the gate and surfaces.
 */
async function searchRead<T>(
	context: WikidataContext,
	params: Record<string, string>,
	options: WikidataReadOptions | undefined,
): Promise<T> {
	const request = requestOptions(options);
	for (let attempt = 0; ; attempt++) {
		try {
			return await context.wikimedia.action<T>(WIKIDATA_HOST, params, request);
		} catch (error) {
			const busy = error instanceof WikimediaApiError && error.code === SEARCH_BUSY_CODE;
			if (!busy || attempt >= SEARCH_BUSY_RETRIES) throw error;
			context.logger.debug('wikidata: search backend busy, asking again', { attempt: attempt + 1 });
			await sleep(
				SEARCH_BUSY_PAUSE_MIN_MS +
					Math.random() * (SEARCH_BUSY_PAUSE_MAX_MS - SEARCH_BUSY_PAUSE_MIN_MS),
			);
		}
	}
}

interface StatementSearchPage {
	title?: unknown;
	pageprops?: { 'wb-sitelinks'?: unknown } | null;
}

/**
 * Reads a generator-search answer: the first page whose title is an item id, with its
 * sitelink count — `null` when the page prop is absent or no count, which is "not known", not
 * "none" (an item without the prop may well have articles). `null` when no item carries the
 * statement — but only for a FINISHED answer (`batchcomplete` present, no `warnings`).
 * Anything else without a hit throws: a search that was cut short is no statement, and
 * cached it would be a miss for the whole lifetime of the entry.
 */
function parseStatementSearch(data: unknown): WikidataExternalIdMatch | null {
	const body = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : null;
	const query = body?.query as { pages?: unknown } | null | undefined;
	const pages =
		typeof query?.pages === 'object' && query.pages !== null
			? (Object.values(query.pages) as (StatementSearchPage | null)[])
			: [];
	const page = pages.find((candidate) => isWikidataQid(candidate?.title));
	if (page === undefined || page === null) {
		if (
			body === null ||
			!('batchcomplete' in body) ||
			(body.warnings !== undefined && body.warnings !== null)
		) {
			throw new WikidataResponseError('wikidata: the statement search gave no finished answer');
		}
		return null;
	}
	const raw = page.pageprops?.['wb-sitelinks'];
	// The prop comes as a string of digits; anything else is no count.
	const count =
		typeof raw === 'number' || (typeof raw === 'string' && /^\d{1,15}$/.test(raw.trim()))
			? Number(raw)
			: NaN;
	return {
		qid: page.title as string,
		sitelinkCount: Number.isSafeInteger(count) && count >= 0 ? count : null,
	};
}

export async function findEntityByExternalId(
	context: WikidataContext,
	property: string,
	value: string,
	options?: WikidataReadOptions,
): Promise<WikidataExternalIdMatch | null> {
	assertProperty(property);
	assertExternalIdValue(value);
	return cachedRead(
		context,
		externalIdKey(property, value),
		async () => {
			// A generator search with the page prop: item id and sitelink count in one answer
			// of about a hundred bytes, where an entity read would be a second request.
			const data = await searchRead<unknown>(
				context,
				{
					action: 'query',
					generator: 'search',
					gsrsearch: `haswbstatement:${property}=${value}`,
					gsrnamespace: '0',
					gsrlimit: '1',
					prop: 'pageprops',
					ppprop: 'wb-sitelinks',
				},
				options,
			);
			return parseStatementSearch(data);
		},
		options,
	);
}

interface EntitySearchEntry {
	id?: unknown;
	label?: unknown;
	aliases?: unknown;
	match?: { text?: unknown } | null;
}

function textOrNull(value: unknown): string | null {
	return typeof value === 'string' && value !== '' ? value : null;
}

/** Reads a `wbsearchentities` answer. Throws when it carries no result list: an empty list
 *  is "nothing found", a missing one is no answer. */
function parseEntitySearch(data: unknown): WikidataEntitySearchCandidate[] {
	const search = (data as { search?: unknown } | null)?.search;
	if (!Array.isArray(search)) {
		throw new WikidataResponseError('wikidata: the entity search answered without a result list');
	}
	const candidates: WikidataEntitySearchCandidate[] = [];
	for (const entry of search as (EntitySearchEntry | null)[]) {
		if (entry === null || typeof entry !== 'object' || !isWikidataQid(entry.id)) continue;
		const aliases = Array.isArray(entry.aliases)
			? entry.aliases.filter((alias): alias is string => typeof alias === 'string')
			: [];
		candidates.push({
			qid: entry.id,
			label: textOrNull(entry.label),
			aliases,
			matchedText: textOrNull(entry.match?.text),
		});
	}
	return candidates;
}

export async function searchEntities(
	context: WikidataContext,
	text: string,
	options: WikidataReadOptions & { language: string; limit?: number },
): Promise<WikidataEntitySearchCandidate[]> {
	if (typeof text !== 'string') throw new TypeError('wikidata: the search text must be a string.');
	assertLanguage(options?.language);
	// `null` is not "left out": only a missing value takes the default.
	const limit = options.limit === undefined ? DEFAULT_SEARCH_LIMIT : options.limit;
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
		throw new RangeError(`wikidata: \`limit\` must be an integer from 1 to ${MAX_SEARCH_LIMIT}.`);
	}
	const search = text.trim();
	// The API answers an empty search with an error body; nothing matches it anyway.
	if (search === '') return deepFreeze([]);
	const key = JSON.stringify([search, options.language, limit]);
	const running = context.searches.get(key);
	// Joined callers share one answer: it is frozen, like every result of this module.
	if (running !== undefined) return (await running) as WikidataEntitySearchCandidate[];
	const flight = (async () =>
		deepFreeze(
			parseEntitySearch(
				await searchRead<unknown>(
					context,
					{
						action: 'wbsearchentities',
						search,
						language: options.language,
						uselang: options.language,
						type: 'item',
						limit: String(limit),
					},
					options,
				),
			),
		))();
	context.searches.set(key, flight);
	try {
		return await flight;
	} finally {
		if (context.searches.get(key) === flight) context.searches.delete(key);
	}
}
