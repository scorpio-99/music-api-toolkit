import { RateLimitError, type Cache, type CachePeek, type CacheWrapOptions } from '../../src/core/index';
import { DAY_MS } from '../core/helpers';
import type { WikimediaClient, WikimediaReadOptions } from '../../src/wikimedia/index';
import { createWikipediaClient } from '../../src/wikipedia/index';
import type {
	WikipediaArticle,
	WikipediaPageviewSeries,
	WikipediaResolvedPageviewWindow,
} from '../../src/wikipedia/index';

export interface ActionCall {
	host: string;
	params: Record<string, string>;
	options: WikimediaReadOptions | undefined;
}

export interface JsonCall {
	url: string;
	options: WikimediaReadOptions | undefined;
}

export interface FakeWikimedia {
	client: WikimediaClient;
	actions: ActionCall[];
	json: JsonCall[];
	/** The most requests that were ever unanswered at the same time. */
	maxInFlight(): number;
}

export interface FakeRoutes {
	/** The answer of an Action API read; throw (or reject) to fail the request. */
	action?: (call: ActionCall, index: number) => unknown;
	/** The answer of a REST read; `null` stands for HTTP 404. */
	json?: (call: JsonCall, index: number) => unknown;
}

/** A Wikimedia client that records every call and answers from `routes`. */
export function fakeWikimedia(routes: FakeRoutes = {}): FakeWikimedia {
	const actions: ActionCall[] = [];
	const json: JsonCall[] = [];
	let inFlight = 0;
	let max = 0;

	async function tracked<T>(run: () => unknown): Promise<T> {
		inFlight++;
		max = Math.max(max, inFlight);
		try {
			return (await run()) as T;
		} finally {
			inFlight--;
		}
	}

	const client: WikimediaClient = {
		action<T>(host: string, params: Record<string, string>, options?: WikimediaReadOptions) {
			const call = { host, params, options };
			const index = actions.push(call) - 1;
			return tracked<T>(() => {
				if (routes.action === undefined) throw new Error(`unexpected action call to ${host}`);
				return routes.action(call, index);
			});
		},
		getJson<T>(url: string, options?: WikimediaReadOptions) {
			const call = { url, options };
			const index = json.push(call) - 1;
			return tracked<T | null>(() => {
				if (routes.json === undefined) throw new Error(`unexpected request to ${url}`);
				return routes.json(call, index);
			});
		},
	};
	return { client, actions, json, maxInFlight: () => max };
}

export interface CacheWrite {
	key: string;
	ttlMs: number;
	value: unknown;
}

export interface RecordingCache extends Cache {
	writes: CacheWrite[];
	keys(): string[];
}

/** A Map behind the `Cache` contract that records what is written and with which TTL. It
 *  never expires an entry and never answers a failure from an old copy, so a rejection in a
 *  test is the reader's own. */
export function recordingCache(): RecordingCache {
	const store = new Map<string, unknown>();
	const flights = new Map<string, Promise<unknown>>();
	const writes: CacheWrite[] = [];

	function wrap<T>(
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		options?: CacheWrapOptions<T>,
	): Promise<T> {
		if (store.has(key) && options?.refresh !== true) return Promise.resolve(store.get(key) as T);
		const running = flights.get(key);
		if (running !== undefined) return running as Promise<T>;
		const flight = (async () => {
			try {
				const value = await fetcher();
				store.set(key, value);
				writes.push({ key, ttlMs: options?.ttlFor ? options.ttlFor(value) : ttlMs, value });
				return value;
			} finally {
				flights.delete(key);
			}
		})();
		flights.set(key, flight);
		return flight;
	}

	function peek<T>(key: string): Promise<CachePeek<T> | null> {
		return Promise.resolve(store.has(key) ? { value: store.get(key) as T, ageMs: 0 } : null);
	}

	return { wrap, peek, clear: () => store.clear(), writes, keys: () => [...store.keys()] };
}

// --- Extract answers -----------------------------------------------------------------------

export interface ExtractPageInit {
	title: string;
	html?: string;
	missing?: boolean;
	invalid?: boolean;
	disambiguation?: boolean;
	/** The requested title when the answer followed a redirect. */
	redirectedFrom?: string;
}

/** An Action API answer in the shape of `formatversion=2`. */
export function extractAnswer(init: ExtractPageInit): unknown {
	const page: Record<string, unknown> = { ns: 0, title: init.title };
	if (init.missing) page.missing = true;
	else if (init.invalid) page.invalid = true;
	else {
		page.pageid = 1001;
		page.extract = init.html ?? '';
	}
	if (init.disambiguation) page.pageprops = { disambiguation: '' };
	const query: Record<string, unknown> = { pages: [page] };
	if (init.redirectedFrom !== undefined) {
		query.redirects = [{ from: init.redirectedFrom, to: init.title }];
	}
	return { batchcomplete: true, query };
}

/** `count` complete sentences of invented prose, 50 characters each plus the joining space. */
export function prose(count: number, word = 'record'): string {
	const sentences: string[] = [];
	for (let index = 1; index <= count; index++) {
		sentences.push(
			`The Example Band released ${word} number ${String(index).padStart(3, '0')} that year.`,
		);
	}
	return sentences.join(' ');
}

export function paragraphs(...texts: string[]): string {
	return texts.map((text) => `<p>${text}</p>`).join('\n');
}

// --- Pageview answers ----------------------------------------------------------------------

function toMs(day: string): number {
	return Date.UTC(Number(day.slice(0, 4)), Number(day.slice(4, 6)) - 1, Number(day.slice(6, 8)));
}

function toDay(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
}

/** Every day from `start` to `end`, inclusive. */
export function daysBetween(start: string, end: string): string[] {
	const days: string[] = [];
	for (let ms = toMs(start); ms <= toMs(end); ms += DAY_MS) days.push(toDay(ms));
	return days;
}

export interface PageviewAnswerInit {
	/** The edition, as in the request path (`en.wikipedia`). */
	project?: string;
	/** The title in its underscore form. */
	article?: string;
	/** Default: `monthly` when every day is the first of a month, else `daily`. */
	granularity?: 'daily' | 'monthly';
	access?: string;
	agent?: string;
}

/** A pageview answer in the per-article endpoint's item shape: one item per `[day, views]`
 *  pair, the hour of the stamp `00` as the endpoint sends it for daily and monthly buckets. */
export function pageviewAnswer(
	points: readonly (readonly [string, unknown])[],
	init: PageviewAnswerInit = {},
): unknown {
	const granularity =
		init.granularity ??
		(points.length > 0 && points.every(([day]) => day.endsWith('01')) ? 'monthly' : 'daily');
	return {
		items: points.map(([day, views]) => ({
			project: init.project ?? 'en.wikipedia',
			article: init.article ?? 'The_Example_Band',
			granularity,
			timestamp: `${day}00`,
			access: init.access ?? 'all-access',
			agent: init.agent ?? 'user',
			views,
		})),
	};
}

/** A daily series as the client returns it; a day mapped to `undefined` is left out. */
export function dailySeries(
	article: WikipediaArticle,
	window: Pick<WikipediaResolvedPageviewWindow, 'start' | 'end'>,
	viewsOn: (day: string, daysBeforeEnd: number) => number | undefined,
): WikipediaPageviewSeries {
	const days = daysBetween(window.start, window.end);
	const points: { date: string; views: number }[] = [];
	days.forEach((day, index) => {
		const views = viewsOn(day, days.length - 1 - index);
		if (views !== undefined) points.push({ date: day, views });
	});
	return {
		article,
		window: { ...window, granularity: 'daily' },
		access: 'all-access',
		agent: 'user',
		points,
		total: points.reduce((sum, point) => sum + point.views, 0),
	};
}

export function at(iso: string): number {
	return new Date(iso).getTime();
}

export { rejectionOf } from '../core/helpers';

// --- Shared articles, clock and answers ----------------------------------------------------

/** The client clock of most tests: late October, so the last full published month is September. */
export const NOW = at('2026-10-26T12:00:00Z');
export const EN: WikipediaArticle = { language: 'en', title: 'The Example Band' };
export const DE: WikipediaArticle = { language: 'de', title: 'Beispielband' };
/** Three months of views, 1400 in all. */
export const MONTHS = pageviewAnswer([
	['20260701', 100],
	['20260801', 1000],
	['20260901', 300],
]);
/** The three months of `MONTHS` as a closed range: a window that stays the same however far the
 *  clock moves (the default all-time window moves on with it, and so does its cache key). */
export const CLOSED_MONTHS = {
	kind: 'range',
	start: '20260701',
	end: '20260930',
	granularity: 'monthly',
} as const;

/** The failure of a throttled Wikimedia request. */
export function throttled(): RateLimitError {
	return new RateLimitError('wikimedia: throttled', {
		provider: 'wikimedia',
		status: 429,
		url: 'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article',
	});
}
export const JA: WikipediaArticle = { language: 'ja', title: 'サンプル' };

/** A pageview route that answers by the edition named in the URL; an `Error` entry fails it. */
export function byEdition(table: Record<string, unknown>): (call: JsonCall) => unknown {
	return (call) => {
		const language = /per-article\/([a-z-]+)\.wikipedia\//.exec(call.url)?.[1] ?? '';
		if (!(language in table)) throw new Error(`unexpected edition in ${call.url}`);
		const answer = table[language];
		if (answer instanceof Error) throw answer;
		return answer;
	};
}

/** A client whose every extract read answers a full biography under the title asked for, and
 *  whose every pageview read answers 5 views. */
export function textWorld(config: Partial<Parameters<typeof createWikipediaClient>[0]> = {}) {
	const wikimedia = fakeWikimedia({
		action: (call) => extractAnswer({ title: call.params.titles ?? '', html: paragraphs(prose(4)) }),
		json: () => pageviewAnswer([['20260901', 5]]),
	});
	const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW, ...config });
	return { wikimedia, wikipedia };
}
