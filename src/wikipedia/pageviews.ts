import { neverStale } from '../core/index';
import { articleId, normalizeArticle, pageviewTitleSegment } from './article';
import type { WikipediaContext } from './context';
import { WikipediaResponseError } from './errors';
import { pageviewsKey } from './keys';
import { resolveWikipediaPageviewWindow } from './pageview-window';
import { SPIKE_LEAD_IN_DAYS, measureWikipediaPageviewSpike, resolveSpikeOptions } from './spike';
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
	WikipediaReadOptions,
	WikipediaResolvedPageviewWindow,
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
		window: resolveWikipediaPageviewWindow(options?.window ?? defaults.window, context.now(), {
			monthPublishLagDays: options?.monthPublishLagDays ?? defaults.monthPublishLagDays,
			dayPublishLagDays: options?.dayPublishLagDays ?? defaults.dayPublishLagDays,
		}),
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
	options: WikipediaReadOptions | undefined,
): Promise<WikipediaPageviewSeries> {
	const { window, access, agent } = read;
	const url =
		`https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/${article.lang}.wikipedia` +
		`/${access}/${agent}/${pageviewTitleSegment(article.title)}` +
		`/${window.granularity}/${window.start}/${window.end}`;
	// Only a 404 arrives as `null`: the endpoint's answer for a title without data in the
	// range (a non-existent edition answers the same). 403, 429, 5xx, a timeout and invalid
	// JSON reject inside the client and must not be caught here — 403 is also a throttle
	// status, and cached as a zero it would blank the figure for the whole TTL.
	const data = await context.wikimedia.getJson<{ items?: unknown }>(url, { priority: options?.priority });

	const points: WikipediaPageviewPoint[] = [];
	let total = 0;
	if (data !== null) {
		const items: unknown = data?.items;
		if (!Array.isArray(items)) {
			throw new WikipediaResponseError('wikipedia: the pageview answer carries no item list');
		}
		for (const item of items as PageviewItem[]) {
			// "YYYYMMDDHH"; an item without a readable day cannot be placed.
			const date = typeof item?.timestamp === 'string' ? /^\d{8}/.exec(item.timestamp)?.[0] : undefined;
			if (date === undefined) continue;
			const views = typeof item.views === 'number' && Number.isFinite(item.views) ? item.views : 0;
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
	options: WikipediaReadOptions | undefined,
): Promise<WikipediaPageviewSeries> {
	const { window, access, agent } = read;
	const series = await context.cache.wrap<WikipediaPageviewSeries>(
		pageviewsKey(
			article.lang,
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
		() => fetchSeries(context, article, read, options),
		// A failed read rejects, with or without `refresh`: an old series in place of the
		// failure would enter a sum as if it were the figure asked for.
		{ refresh: options?.refresh === true, staleIfError: neverStale },
	);
	// A cache may hand every caller the same object; the caller gets one of its own.
	return {
		...series,
		article: { ...series.article },
		window: { ...series.window },
		points: series.points.map((point) => ({ ...point })),
	};
}

/** The distinct articles in input order, each validated before any request is sent. The same
 *  edition with two different titles is two articles. */
function distinct(articles: readonly WikipediaArticle[]): WikipediaArticle[] {
	if (!Array.isArray(articles)) throw new TypeError('wikipedia: `articles` is an array of articles.');
	const seen = new Set<string>();
	const result: WikipediaArticle[] = [];
	for (const article of articles as readonly WikipediaArticle[]) {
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
 * sending the rest is the wrong move — and the editions already answered stay cached.
 */
async function readEach(
	context: WikipediaContext,
	articles: readonly WikipediaArticle[],
	read: PageviewRead,
	options: WikipediaReadOptions | undefined,
): Promise<WikipediaPageviewSeries[]> {
	const result: WikipediaPageviewSeries[] = [];
	for (const article of articles) {
		result.push(await readSeries(context, article, read, options));
	}
	return result;
}

export async function getPageviews(
	context: WikipediaContext,
	article: WikipediaArticle,
	options?: WikipediaPageviewOptions,
): Promise<WikipediaPageviewSeries> {
	const normalized = normalizeArticle(article);
	return readSeries(context, normalized, resolveRead(context, options), options);
}

export async function getPageviewTotal(
	context: WikipediaContext,
	articles: readonly WikipediaArticle[],
	options?: WikipediaPageviewOptions,
): Promise<WikipediaPageviewTotal> {
	const list = distinct(articles);
	const read = resolveRead(context, options);
	// No partial sum: it would understate the figure and look like a real one.
	const all = await readEach(context, list, read, options);
	let total = 0;
	for (const series of all) total += series.total;
	return {
		total,
		window: { ...read.window },
		editions: all.map((series) => ({ article: series.article, total: series.total })),
	};
}

export async function getPageviewSpike(
	context: WikipediaContext,
	articles: readonly WikipediaArticle[],
	options?: WikipediaPageviewSpikeReadOptions,
): Promise<WikipediaPageviewSpike | null> {
	const { recentDays, baselineDays } = resolveSpikeOptions(options);
	const list = distinct(articles);
	if (list.length === 0) return null;
	// The window is the measure's own: both periods and, in front of them, the days that show
	// the article existed when the baseline began. Without those, one day without views at the
	// baseline's start would read as "too young". Which traffic is counted is the caller's
	// choice, and it is part of each series' cache key.
	const read = resolveRead(context, {
		window: { kind: 'days', count: recentDays + baselineDays + SPIKE_LEAD_IN_DAYS },
		access: options?.access,
		agent: options?.agent,
	});
	return measureWikipediaPageviewSpike(await readEach(context, list, read, options), options);
}
