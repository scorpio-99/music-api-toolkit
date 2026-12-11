import { deepFreeze, wrapWithStaleOnError } from '../core/internal';
import { articleId, editionOf, normalizeArticle, normalizeTitle, pageviewTitleSegment } from './article';
import {
	WIKIPEDIA_PROVIDER,
	callReadOf,
	malformedAnswer,
	type WikipediaCallRead,
	type WikipediaContext,
} from './context';
import { pageviewTotalKey, pageviewsKey } from './keys';
import { resolveWikipediaPageviewWindow } from './pageview-window';
import { measureResolvedSpike, resolveSpikeLeadInDays, resolveSpikeOptions } from './spike';
import type {
	WikipediaArticle,
	WikipediaPageviewAccess,
	WikipediaPageviewAgent,
	WikipediaPageviewOptions,
	WikipediaPageviewPoint,
	WikipediaPageviewSeries,
	WikipediaPageviewSpike,
	WikipediaPageviewSpikeReadOptions,
	WikipediaPageviewTotal,
	WikipediaResolvedPageviewWindow,
	WikipediaTitles,
} from './types';

const ACCESS: readonly string[] = ['all-access', 'desktop', 'mobile-web', 'mobile-app'];
const AGENTS: readonly string[] = ['user', 'all-agents', 'spider', 'automated'];

/** Both values become path segments, so only the documented ones pass. */
export function assertAccess(access: string): WikipediaPageviewAccess {
	if (!ACCESS.includes(access)) {
		throw new TypeError(
			`wikipedia: unknown pageview access ${JSON.stringify(access)}: one of ${ACCESS.join(', ')}.`,
		);
	}
	return access as WikipediaPageviewAccess;
}

export function assertAgent(agent: string): WikipediaPageviewAgent {
	if (!AGENTS.includes(agent)) {
		throw new TypeError(
			`wikipedia: unknown pageview agent ${JSON.stringify(agent)}: one of ${AGENTS.join(', ')}.`,
		);
	}
	return agent as WikipediaPageviewAgent;
}

const TOTAL_STORES: readonly string[] = ['series', 'total'];

export function assertTotalStore(store: string): 'series' | 'total' {
	if (!TOTAL_STORES.includes(store)) {
		throw new TypeError(
			`wikipedia: unknown \`totalStore\` ${JSON.stringify(store)}: one of ${TOTAL_STORES.join(', ')}.`,
		);
	}
	return store as 'series' | 'total';
}

/** The instant a call's window is resolved from: the call's own, else the client's clock. */
function instantOf(context: WikipediaContext, now: number | undefined): number {
	if (now === undefined) return context.now();
	if (typeof now !== 'number' || !(Math.abs(now) <= 8.64e15)) {
		throw new RangeError(`wikipedia: \`now\` must be a finite number of epoch ms, got ${String(now)}.`);
	}
	return now;
}

/** What one read asks for, fixed before its first request. */
interface PageviewRead {
	window: WikipediaResolvedPageviewWindow;
	access: WikipediaPageviewAccess;
	agent: WikipediaPageviewAgent;
}

/** Reads the clock ONCE. Every edition of a call shares this window: resolved per edition, a
 *  call that runs across midnight at a month's turn would sum different months. */
function resolveRead(context: WikipediaContext, options: WikipediaPageviewOptions | undefined): PageviewRead {
	const defaults = context.pageviews;
	return {
		window: resolveWikipediaPageviewWindow(
			options?.window ?? defaults.window,
			instantOf(context, options?.now),
			{
				monthPublishLagDays: options?.monthPublishLagDays ?? defaults.monthPublishLagDays,
				dayPublishLagDays: options?.dayPublishLagDays ?? defaults.dayPublishLagDays,
			},
		),
		access: assertAccess(options?.access ?? defaults.access),
		agent: assertAgent(options?.agent ?? defaults.agent),
	};
}

interface PageviewItem {
	timestamp?: unknown;
	views?: unknown;
}

async function fetchSeries(
	context: WikipediaContext,
	article: WikipediaArticle,
	read: PageviewRead,
	call: WikipediaCallRead,
): Promise<WikipediaPageviewSeries> {
	const { window, access, agent } = read;
	const url =
		`https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/${article.language}.wikipedia` +
		`/${access}/${agent}/${pageviewTitleSegment(article.title)}` +
		`/${window.granularity}/${window.start}/${window.end}`;
	// Only a 404 arrives as `null`: the endpoint's answer for a title without data in the
	// range (a non-existent edition answers the same). 403, 429, 5xx, a timeout and invalid
	// JSON reject inside the client and must not be caught here — 403 is also a throttle
	// status, and cached as a zero it would blank the figure for the whole TTL.
	const data = await context.wikimedia.getJson<{ items?: unknown }>(url, call.request);

	const points: WikipediaPageviewPoint[] = [];
	let total = 0;
	if (data !== null) {
		const items: unknown = data?.items;
		if (!Array.isArray(items)) {
			throw malformedAnswer('the pageview answer carries no item list', url);
		}
		for (const item of items as PageviewItem[]) {
			// "YYYYMMDDHH"; an item without a readable day cannot be placed.
			const date = typeof item?.timestamp === 'string' ? /^\d{8}/.exec(item.timestamp)?.[0] : undefined;
			if (date === undefined) continue;
			// A view count is a whole number of at least 0; anything else counts as no views.
			const views =
				Number.isSafeInteger(item.views) && (item.views as number) >= 0 ? (item.views as number) : 0;
			points.push({ date, views });
			total += views;
		}
	} else {
		context.logger.debug('wikipedia: no pageview data for this title', { ...article });
	}
	return { article: { ...article }, window: { ...window }, access, agent, points, total };
}

async function readSeries(
	context: WikipediaContext,
	article: WikipediaArticle,
	read: PageviewRead,
	call: WikipediaCallRead,
): Promise<WikipediaPageviewSeries> {
	const { window, access, agent } = read;
	const series = await wrapWithStaleOnError<WikipediaPageviewSeries>(
		context.cache,
		pageviewsKey(
			article.language,
			article.title,
			access,
			agent,
			window.granularity,
			window.start,
			window.end,
		),
		// A closed monthly window does not change; daily figures are revised for a short
		// time after they appear.
		window.granularity === 'monthly' ? context.ttl.pageviewsMonthlyMs : context.ttl.pageviewsDailyMs,
		async () => deepFreeze(await fetchSeries(context, article, read, call)),
		// By default a failed read rejects, with or without `refresh`: an old series in place
		// of the failure would enter a sum as if it were the figure asked for.
		{
			refresh: call.refresh,
			staleOnError: context.staleOnError,
			maxStaleMs: context.ttl.maxStaleMs,
			provider: WIKIPEDIA_PROVIDER,
			kind: 'pageviews',
			// "No data for this title" is no evidence once the source cannot be asked.
			isMiss: (stored) => stored.points.length === 0,
			onStale: context.onStale,
		},
	);
	// Core's `deepFreeze` rule: every caller gets the same frozen series, also from a cache
	// that hands out a copy of its own.
	return deepFreeze(series);
}

/** One article's summed views, stored as the number alone (`totalStore: 'total'`): the series
 *  is fetched and dropped, and nothing here reads or writes the series entries. */
function readTotal(
	context: WikipediaContext,
	article: WikipediaArticle,
	read: PageviewRead,
	call: WikipediaCallRead,
): Promise<number> {
	const { window, access, agent } = read;
	return wrapWithStaleOnError<number>(
		context.cache,
		pageviewTotalKey(
			article.language,
			article.title,
			access,
			agent,
			window.granularity,
			window.start,
			window.end,
		),
		window.granularity === 'monthly' ? context.ttl.pageviewsMonthlyMs : context.ttl.pageviewsDailyMs,
		async () => (await fetchSeries(context, article, read, call)).total,
		{
			refresh: call.refresh,
			staleOnError: context.staleOnError,
			maxStaleMs: context.ttl.maxStaleMs,
			provider: WIKIPEDIA_PROVIDER,
			kind: 'pageview-total',
			isMiss: (stored) => stored === 0,
			onStale: context.onStale,
		},
	);
}

function has(object: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(object, key);
}

/** One article per entry of a titles table, in key order. A key is read as the edition it
 *  names (`nb` as `no`); when the table also holds that edition's own key, that entry wins and
 *  the alias is skipped, so one edition is never counted twice. A `null` or `undefined` title
 *  is no article. */
function articlesOfTitles(table: WikipediaTitles): WikipediaArticle[] {
	const { titles } = table;
	if (typeof titles !== 'object' || titles === null || Array.isArray(titles)) {
		throw new TypeError('wikipedia: `titles` is an object of titles by language code.');
	}
	const articles: WikipediaArticle[] = [];
	for (const key of Object.keys(titles)) {
		const title: unknown = titles[key];
		if (title === undefined || title === null) continue;
		const language = editionOf(key);
		if (language !== key && has(titles, language)) continue;
		articles.push({ language, title: normalizeTitle(title as string) });
	}
	return articles;
}

/** The distinct articles in input order, each validated before any request is sent: a list,
 *  or a titles table. The same edition with two different titles is two articles. */
function distinct(articles: readonly WikipediaArticle[] | WikipediaTitles): WikipediaArticle[] {
	if (typeof articles !== 'object' || articles === null) {
		throw new TypeError('wikipedia: `articles` is an array of articles or an object of `titles`.');
	}
	const list = Array.isArray(articles)
		? (articles as readonly WikipediaArticle[])
		: articlesOfTitles(articles as WikipediaTitles);
	const seen = new Set<string>();
	const result: WikipediaArticle[] = [];
	for (const article of list) {
		const normalized = normalizeArticle(article);
		const id = articleId(normalized);
		if (seen.has(id)) continue;
		seen.add(id);
		result.push(normalized);
	}
	return result;
}

/**
 * One edition after the other, each awaited before the next is sent: this library reads the
 * metrics endpoints serially (the Wikimedia client's metrics lane has one slot by default, and
 * this loop does not queue ahead of it). The first failure ends the loop — after a throttle answer,
 * sending the rest is the wrong move — and the editions already answered stay cached. Every
 * edition goes out under the call's one ticket, so the call keeps its place between them.
 */
async function readEach(
	context: WikipediaContext,
	articles: readonly WikipediaArticle[],
	read: PageviewRead,
	call: WikipediaCallRead,
): Promise<WikipediaPageviewSeries[]> {
	const result: WikipediaPageviewSeries[] = [];
	for (const article of articles) {
		result.push(await readSeries(context, article, read, call));
	}
	return result;
}

export async function getPageviews(
	context: WikipediaContext,
	article: WikipediaArticle,
	options?: WikipediaPageviewOptions,
): Promise<WikipediaPageviewSeries> {
	const normalized = normalizeArticle(article);
	// Read by `getPageviewTotal` only, but a wrong value is a mistake here too.
	if (options?.totalStore !== undefined) assertTotalStore(options.totalStore);
	const read = resolveRead(context, options);
	return readSeries(context, normalized, read, callReadOf(options));
}

export async function getPageviewTotal(
	context: WikipediaContext,
	articles: readonly WikipediaArticle[] | WikipediaTitles,
	options?: WikipediaPageviewOptions,
): Promise<WikipediaPageviewTotal> {
	const list = distinct(articles);
	const read = resolveRead(context, options);
	const store = assertTotalStore(options?.totalStore ?? context.pageviews.totalStore);
	const call = callReadOf(options);
	// No partial sum: it would understate the figure and look like a real one. One edition
	// after the other, like every read of the metrics endpoints; the first failure ends it.
	const editions: { article: WikipediaArticle; total: number }[] = [];
	if (store === 'total') {
		for (const article of list) {
			editions.push({
				article: { ...article },
				total: await readTotal(context, article, read, call),
			});
		}
	} else {
		for (const series of await readEach(context, list, read, call)) {
			editions.push({ article: series.article, total: series.total });
		}
	}
	let total = 0;
	for (const edition of editions) total += edition.total;
	return { total, window: { ...read.window }, editions };
}

export async function getPageviewSpike(
	context: WikipediaContext,
	articles: readonly WikipediaArticle[] | WikipediaTitles,
	options?: WikipediaPageviewSpikeReadOptions,
): Promise<WikipediaPageviewSpike | null> {
	const spike = resolveSpikeOptions(options);
	const { recentDays, baselineDays } = spike;
	const leadInDays = resolveSpikeLeadInDays(options?.leadInDays);
	const list = distinct(articles);
	const call = callReadOf(options);
	// The window is the measure's own: both periods and, in front of them, the days that show
	// the article existed when the baseline began. Without those, one day without views at the
	// baseline's start would read as "too young". Which traffic is counted is the caller's
	// choice, and it is part of each series' cache key.
	const read = resolveRead(context, {
		window: { kind: 'days', count: recentDays + baselineDays + leadInDays },
		access: options?.access,
		agent: options?.agent,
		now: options?.now,
	});
	// After the options are checked: a wrong one is refused for an empty list too.
	if (list.length === 0) return null;
	return measureResolvedSpike(await readEach(context, list, read, call), spike);
}
