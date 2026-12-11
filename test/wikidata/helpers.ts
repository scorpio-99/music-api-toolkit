import { createMemoryCache, type Cache, type Logger } from '../../src/core/index';
import { createWikidataClient, type WikidataClient, type WikidataTtlConfig } from '../../src/wikidata/index';
import { createWikimediaClient } from '../../src/wikimedia/index';
import { fakeResponse, type FakeResponseInit } from '../core/helpers';
import { TEST_USER_AGENT } from '../wikimedia/helpers';

/** The User-Agent of the Wikimedia tests: Wikidata reads go through that client. */
export { TEST_USER_AGENT } from '../wikimedia/helpers';

export interface Harness {
	wikidata: WikidataClient;
	cache: Cache;
	/** The decoded query of every request sent, in order. */
	requests: URLSearchParams[];
	urls: string[];
}

/** A Wikidata client over a real Wikimedia client (pacing out of the way) and a fetch answered by
 *  `answer`, which sees the decoded parameters of the Action request. */
export function createHarness(
	answer: (params: URLSearchParams, index: number) => FakeResponseInit,
	options: { cache?: Cache | false; ttl?: Partial<WikidataTtlConfig>; logger?: Logger } = {},
): Harness {
	const requests: URLSearchParams[] = [];
	const urls: string[] = [];
	const wikimedia = createWikimediaClient({
		userAgent: TEST_USER_AGENT,
		limits: { minIntervalMs: 0, requestsPerSecond: 1_000 },
		slowRequest: false,
		fetch: async (url) => {
			const params = new URL(url).searchParams;
			urls.push(url);
			requests.push(params);
			return fakeResponse(answer(params, requests.length - 1));
		},
	});
	const cache =
		options.cache === false
			? createMemoryCache({ maxEntries: 0 })
			: (options.cache ?? createMemoryCache());
	const wikidata = createWikidataClient({
		wikimedia,
		cache: options.cache === false ? false : cache,
		ttl: options.ttl,
		logger: options.logger,
	});
	return { wikidata, cache, requests, urls };
}

export function searchHit(qid: string, sitelinks?: number): FakeResponseInit {
	const page: Record<string, unknown> = { pageid: 1, ns: 0, title: qid, index: 1 };
	if (sitelinks !== undefined) page.pageprops = { 'wb-sitelinks': String(sitelinks) };
	return { body: { batchcomplete: '', query: { pages: { '1': page } } } };
}

export function searchNone(): FakeResponseInit {
	return { body: { batchcomplete: '' } };
}

export function errorBody(code: string): FakeResponseInit {
	return { body: { error: { code, info: 'synthetic' } } };
}

export function rankedClaim(value: unknown, rank: 'preferred' | 'normal' | 'deprecated' = 'normal'): unknown {
	return { mainsnak: { snaktype: 'value', datavalue: { value } }, rank };
}

export function claims(property: string, ...statements: unknown[]): FakeResponseInit {
	return { body: { claims: statements.length === 0 ? {} : { [property]: statements } } };
}

/** An entities answer: `null` marks an item as missing. */
export function entities(byId: Record<string, Record<string, unknown> | null>): FakeResponseInit {
	const body: Record<string, unknown> = {};
	for (const [qid, entity] of Object.entries(byId)) {
		body[qid] = entity === null ? { id: qid, missing: '' } : { type: 'item', id: qid, ...entity };
	}
	return { body: { entities: body, success: 1 } };
}

export function sitelinksOf(bySite: Record<string, string>): Record<string, unknown> {
	const sitelinks: Record<string, unknown> = {};
	for (const [site, title] of Object.entries(bySite)) sitelinks[site] = { site, title, badges: [] };
	return { sitelinks };
}

export function labelsOf(byLanguage: Record<string, string>): Record<string, unknown> {
	const labels: Record<string, unknown> = {};
	for (const [language, value] of Object.entries(byLanguage)) labels[language] = { language, value };
	return { labels };
}

/** The shared helper, kept importable from here. */
export { rejectionOf } from '../core/helpers';
