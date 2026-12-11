import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { HttpError, RateLimitError, TimeoutError, isParseError } from '../../src/core/index';
import { createWikimediaClient } from '../../src/wikimedia/index';
import {
	WIKIMEDIA_PAGEVIEWS_LICENSE,
	createWikipediaClient,
	type WikipediaPageviewAccess,
	type WikipediaPageviewAgent,
} from '../../src/wikipedia/index';
import { fakeResponse } from '../core/helpers';
import {
	DE,
	EN,
	JA,
	MONTHS,
	NOW,
	at,
	fakeWikimedia,
	pageviewAnswer,
	recordingCache,
	rejectionOf,
} from './fixtures';

const BASE = 'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article';

afterEach(() => {
	vi.useRealTimers();
});

describe('getPageviews', () => {
	it('requests the all-time window of human readers on every platform by default', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });

		const series = await wikipedia.getPageviews({ language: 'en', title: ' The_Example Band ' });

		expect(wikimedia.json.map((call) => call.url)).toEqual([
			`${BASE}/en.wikipedia/all-access/user/The_Example_Band/monthly/20150701/20260930`,
		]);
		expect(wikimedia.actions).toEqual([]);
		expect(series).toEqual({
			article: EN,
			window: { start: '20150701', end: '20260930', granularity: 'monthly' },
			access: 'all-access',
			agent: 'user',
			points: [
				{ date: '20260701', views: 100 },
				{ date: '20260801', views: 1000 },
				{ date: '20260901', views: 300 },
			],
			total: 1400,
		});
	});

	it('puts access, agent, granularity and window into the URL', async () => {
		const wikimedia = fakeWikimedia({ json: () => pageviewAnswer([]) });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });

		await wikipedia.getPageviews(DE, {
			window: { kind: 'days', count: 7 },
			access: 'mobile-web',
			agent: 'all-agents',
			dayPublishLagDays: 1,
			priority: 'high',
		});
		await wikipedia.getPageviews(DE, { window: { kind: 'months', count: 2 }, monthPublishLagDays: 30 });

		expect(wikimedia.json).toEqual([
			{
				url: `${BASE}/de.wikipedia/mobile-web/all-agents/Beispielband/daily/20261019/20261025`,
				options: { priority: 'high', ticket: { kind: 'queue-ticket' } },
			},
			{
				url: `${BASE}/de.wikipedia/all-access/user/Beispielband/monthly/20260701/20260831`,
				options: { priority: undefined, ticket: { kind: 'queue-ticket' } },
			},
		]);
		// Each call its own ticket.
		expect(wikimedia.json[0]?.options?.ticket).not.toBe(wikimedia.json[1]?.options?.ticket);
	});

	it('takes the defaults from the configuration', async () => {
		const wikimedia = fakeWikimedia({ json: () => pageviewAnswer([]) });
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			now: () => NOW,
			pageviews: { window: { kind: 'months', count: 3 }, access: 'desktop', agent: 'spider' },
		});
		await wikipedia.getPageviews(EN);
		expect(wikimedia.json[0]?.url).toBe(
			`${BASE}/en.wikipedia/desktop/spider/The_Example_Band/monthly/20260701/20260930`,
		);
	});

	it('takes both publishing lags from the configuration, and a per-call lag over them', async () => {
		const wikimedia = fakeWikimedia({ json: () => pageviewAnswer([]) });
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			now: () => NOW,
			pageviews: { monthPublishLagDays: 40, dayPublishLagDays: 5 },
		});
		const windowOf = (index: number): string | undefined =>
			wikimedia.json[index]?.url.split('/The_Example_Band/')[1];
		// 40 days before 2026-10-26 is in September: August is the last full published month
		// (the default lag of 3 days would give September).
		await wikipedia.getPageviews(EN);
		expect(windowOf(0)).toBe('monthly/20150701/20260831');
		// 5 days back instead of the default 2.
		await wikipedia.getPageviews(EN, { window: { kind: 'days', count: 7 } });
		expect(windowOf(1)).toBe('daily/20261015/20261021');
		await wikipedia.getPageviews(EN, {
			window: { kind: 'days', count: 7 },
			dayPublishLagDays: 0,
		});
		expect(windowOf(2)).toBe('daily/20261020/20261026');
		await wikipedia.getPageviews(EN, { monthPublishLagDays: 0 });
		expect(windowOf(3)).toBe('monthly/20150701/20260930');
	});

	it('escapes the title as one path segment', async () => {
		const wikimedia = fakeWikimedia({ json: () => pageviewAnswer([]) });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		await wikipedia.getPageviews({ language: 'en', title: 'Sample/Band' });
		await wikipedia.getPageviews(JA);
		await wikipedia.getPageviews({ language: 'en', title: 'Who? (band)' });
		expect(wikimedia.json.map((call) => call.url.split('/user/')[1]?.split('/monthly/')[0])).toEqual([
			'Sample%2FBand',
			'%E3%82%B5%E3%83%B3%E3%83%97%E3%83%AB',
			'Who%3F_(band)',
		]);
	});

	it('counts views that are not a number as 0 and skips an item it cannot date', async () => {
		const wikimedia = fakeWikimedia({
			json: () => ({
				items: [
					{ timestamp: '2026070100', views: 5 },
					{ timestamp: '2026080100', views: '7' },
					{ timestamp: '2026090100' },
					{ timestamp: 'soon', views: 1000 },
					// A day that does not open the stamp is no day of the series.
					{ timestamp: 'x2026120100', views: 1000 },
					{ views: 1000 },
					null,
					{ timestamp: '2026100100', views: Number.NaN },
					{ timestamp: '2026110100', views: 2 },
				],
			}),
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		const series = await wikipedia.getPageviews(EN);
		expect(series.total).toBe(7);
		expect(series.points.map((point) => point.date)).toEqual([
			'20260701',
			'20260801',
			'20260901',
			'20261001',
			'20261101',
		]);
	});

	it('a 404 is a stored zero', async () => {
		const wikimedia = fakeWikimedia({ json: () => null });
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache, now: () => NOW });

		const series = await wikipedia.getPageviews(EN);
		const again = await wikipedia.getPageviews(EN);

		expect(series).toMatchObject({ total: 0, points: [], article: EN });
		expect(again.total).toBe(0);
		expect(wikimedia.json).toHaveLength(1);
		expect(cache.writes).toHaveLength(1);
		expect(cache.writes[0]?.value).toMatchObject({ total: 0 });
	});

	it.each([
		[
			'429',
			new RateLimitError('synthetic', { provider: 'wikimedia', status: 429, url: 'https://x.test/' }),
		],
		['403', new HttpError('synthetic', { provider: 'wikimedia', status: 403, url: 'https://x.test/' })],
		['503', new HttpError('synthetic', { provider: 'wikimedia', status: 503, url: 'https://x.test/' })],
		['a timeout', new TimeoutError('synthetic', { provider: 'wikimedia', timeoutMs: 15_000 })],
	])('%s rejects with the error as thrown and stores nothing', async (_name, failure) => {
		const wikimedia = fakeWikimedia({
			json: () => {
				throw failure;
			},
		});
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache, now: () => NOW });
		expect(await rejectionOf(wikipedia.getPageviews(EN))).toBe(failure);
		expect(cache.writes).toEqual([]);
		// Nothing remembered: the next call asks again.
		await rejectionOf(wikipedia.getPageviews(EN));
		expect(wikimedia.json).toHaveLength(2);
	});

	it('an answer without an item list rejects instead of counting as zero', async () => {
		const wikimedia = fakeWikimedia({ json: () => ({ detail: 'synthetic' }) });
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache, now: () => NOW });
		const error = await rejectionOf(wikipedia.getPageviews(EN));
		expect(isParseError(error)).toBe(true);
		expect(error).toMatchObject({
			provider: 'wikipedia',
			url: `${BASE}/en.wikipedia/all-access/user/The_Example_Band/monthly/20150701/20260930`,
		});
		expect(cache.writes).toEqual([]);
	});

	it('rejects with TypeError for an invalid article or option, before any request', async () => {
		const wikimedia = fakeWikimedia();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		expect(await rejectionOf(wikipedia.getPageviews({ language: 'en/', title: 'T' }))).toBeInstanceOf(
			TypeError,
		);
		expect(await rejectionOf(wikipedia.getPageviews({ language: 'en', title: 'a|b' }))).toBeInstanceOf(
			TypeError,
		);
		expect(
			await rejectionOf(wikipedia.getPageviews(EN, { access: '../all' as unknown as 'desktop' })),
		).toBeInstanceOf(TypeError);
		expect(
			await rejectionOf(wikipedia.getPageviews(EN, { window: { kind: 'days', count: 0 } })),
		).toBeInstanceOf(RangeError);
		expect(wikimedia.json).toEqual([]);
	});

	it('hands every caller a frozen series that no caller can change', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		const first = await wikipedia.getPageviews(EN);
		expect(Object.isFrozen(first.points[0])).toBe(true);
		// The type says read-only; the runtime holds it against a caller that writes anyway.
		const writable = first as unknown as { points: unknown[]; window: { end: string } };
		expect(() => {
			writable.points.length = 0;
		}).toThrow(TypeError);
		expect(() => {
			writable.window.end = 'changed';
		}).toThrow(TypeError);
		expect(await wikipedia.getPageviews(EN)).toMatchObject({ total: 1400, window: { end: '20260930' } });
		expect((await wikipedia.getPageviews(EN)).points).toHaveLength(3);
	});

	it('names the licence of the figures', () => {
		expect(WIKIMEDIA_PAGEVIEWS_LICENSE).toMatchObject({
			id: 'CC0-1.0',
			url: 'https://creativecommons.org/publicdomain/zero/1.0/',
		});
	});
});

describe('getPageviews: cache', () => {
	it('keys a series by window, access and agent, with a TTL by granularity', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache, now: () => NOW });

		await wikipedia.getPageviews({ language: 'en', title: 'The_Example_Band' });
		await wikipedia.getPageviews(EN, { access: 'desktop', agent: 'all-agents' });
		await wikipedia.getPageviews(EN, { window: { kind: 'days', count: 7 } });

		expect(cache.writes.map((write) => [write.key, write.ttlMs])).toEqual([
			[
				'wikipedia:pageviews:v1:en:The Example Band:all-access:user:monthly:20150701:20260930',
				604_800_000,
			],
			[
				'wikipedia:pageviews:v1:en:The Example Band:desktop:all-agents:monthly:20150701:20260930',
				604_800_000,
			],
			[
				'wikipedia:pageviews:v1:en:The Example Band:all-access:user:daily:20261018:20261024',
				86_400_000,
			],
		]);
	});

	it('a new month is a new key and a new request', async () => {
		let now = NOW;
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache, now: () => now });

		await wikipedia.getPageviews(EN);
		now = at('2026-10-31T23:00:00Z');
		await wikipedia.getPageviews(EN);
		expect(wikimedia.json).toHaveLength(1);

		now = at('2026-11-04T00:00:00Z');
		await wikipedia.getPageviews(EN);
		expect(wikimedia.json).toHaveLength(2);
		expect(cache.keys().map((key) => key.split(':').pop())).toEqual(['20260930', '20261031']);
	});

	it('refresh skips the read and writes again', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache, now: () => NOW });
		await wikipedia.getPageviews(EN);
		await wikipedia.getPageviews(EN, { refresh: true });
		expect(wikimedia.json).toHaveLength(2);
		expect(cache.writes).toHaveLength(2);
	});
});

describe('getPageviews: a failed read is never answered from a stored copy', () => {
	const failure = new HttpError('synthetic', {
		provider: 'wikimedia',
		status: 503,
		url: 'https://x.test/',
	});

	function switchable(first: unknown) {
		let answer: unknown = first;
		const wikimedia = fakeWikimedia({
			json: () => {
				if (answer instanceof Error) throw answer;
				return answer;
			},
		});
		// The default cache: the one that keeps a copy a failure could be answered from.
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		return { wikimedia, wikipedia, set: (next: unknown) => (answer = next) };
	}

	it('a failed refresh rejects although a series is stored', async () => {
		const world = switchable(MONTHS);
		expect((await world.wikipedia.getPageviews(EN)).total).toBe(1400);
		world.set(failure);
		expect(await rejectionOf(world.wikipedia.getPageviews(EN, { refresh: true }))).toBe(failure);
		expect(await rejectionOf(world.wikipedia.getPageviewTotal([EN], { refresh: true }))).toBe(failure);
		expect(world.wikimedia.json).toHaveLength(3);
		// Without refresh the stored series is still the answer inside its TTL.
		expect((await world.wikipedia.getPageviews(EN)).total).toBe(1400);
	});

	it('a failed refresh rejects although a zero is stored', async () => {
		const world = switchable(null);
		expect((await world.wikipedia.getPageviews(EN)).total).toBe(0);
		world.set(failure);
		expect(await rejectionOf(world.wikipedia.getPageviews(EN, { refresh: true }))).toBe(failure);
	});

	it('an expired series does not answer a failure without refresh either', async () => {
		vi.useFakeTimers();
		const world = switchable(MONTHS);
		await world.wikipedia.getPageviews(EN);
		world.set(failure);
		vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000 + 1);
		expect(await rejectionOf(world.wikipedia.getPageviews(EN))).toBe(failure);
	});
});

describe('getPageviews: the series names what was read', () => {
	it('carries access and agent as their unions', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		const series = await wikipedia.getPageviews(EN, { access: 'mobile-app', agent: 'spider' });
		expectTypeOf(series.access).toEqualTypeOf<WikipediaPageviewAccess>();
		expectTypeOf(series.agent).toEqualTypeOf<WikipediaPageviewAgent>();
		expect([series.access, series.agent]).toEqual(['mobile-app', 'spider']);
	});
});

describe('pageviews through the real Wikimedia client', () => {
	it('never has two pageview requests in flight, across concurrent callers too', async () => {
		vi.useFakeTimers();
		let inFlight = 0;
		let maxInFlight = 0;
		const urls: string[] = [];
		const wikimedia = createWikimediaClient({
			userAgent: 'example-app/1.0 (https://example.org/contact)',
			fetch: async (url) => {
				urls.push(url);
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				// Longer than the client's spacing between request starts: spacing alone
				// would not keep two of these apart.
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 600);
				});
				inFlight--;
				return fakeResponse({ body: MONTHS });
			},
		});
		const wikipedia = createWikipediaClient({ wikimedia, now: () => NOW });

		const all = Promise.all([
			wikipedia.getPageviewTotal([EN, DE, JA]),
			wikipedia.getPageviews({ language: 'fr', title: 'Groupe Exemple' }),
			wikipedia.getPageviewSpike([{ language: 'es', title: 'Banda Ejemplo' }]),
		]);
		await vi.advanceTimersByTimeAsync(30_000);
		const [total, single, spike] = await all;

		expect(urls).toHaveLength(5);
		expect(urls.every((url) => url.startsWith(`${BASE}/`))).toBe(true);
		expect(maxInFlight).toBe(1);
		expect(total.total).toBe(4200);
		expect(single.total).toBe(1400);
		// Three days with data in the daily window: too few to judge.
		expect(spike).toBeNull();
	});

	it('reads the 404 of the real client as a zero and its 403 as a failure', async () => {
		const statuses: Record<string, number> = { en: 404, de: 403 };
		const wikimedia = createWikimediaClient({
			userAgent: 'example-app/1.0 (https://example.org/contact)',
			limits: { minIntervalMs: 0 },
			fetch: async (url) => {
				const lang = /per-article\/([a-z]+)\./.exec(url)?.[1] ?? '';
				return fakeResponse({ status: statuses[lang] ?? 200, body: { detail: 'synthetic' } });
			},
		});
		const wikipedia = createWikipediaClient({ wikimedia, now: () => NOW });

		expect((await wikipedia.getPageviews(EN)).total).toBe(0);
		const error = await rejectionOf(wikipedia.getPageviewTotal([EN, DE]));
		expect(error).toBeInstanceOf(HttpError);
		expect((error as HttpError).status).toBe(403);
	});
});

describe('pageview reads: a per-call now', () => {
	it('resolves the window from the instant the call names instead of the client clock', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		await wikipedia.getPageviews(EN, { window: { kind: 'days', count: 3 } });
		await wikipedia.getPageviews(EN, {
			window: { kind: 'days', count: 3 },
			now: at('2026-01-10T00:00:00Z'),
		});
		await wikipedia.getPageviewTotal([EN], {
			window: { kind: 'months', count: 1 },
			now: at('2025-03-15T00:00:00Z'),
		});
		await wikipedia.getPageviewSpike([EN], { leadInDays: 0, now: at('2026-01-10T00:00:00Z') });
		expect(wikimedia.json.map((call) => call.url.split('/The_Example_Band/')[1])).toEqual([
			'daily/20261022/20261024',
			'daily/20260106/20260108',
			'monthly/20250201/20250228',
			'daily/20251110/20260108',
		]);
	});

	it.each([Number.NaN, Number.POSITIVE_INFINITY, '2026-01-10'])(
		'rejects %s with RangeError',
		async (value) => {
			const wikimedia = fakeWikimedia({ json: () => MONTHS });
			const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
			expect(await rejectionOf(wikipedia.getPageviews(EN, { now: value as never }))).toBeInstanceOf(
				RangeError,
			);
			expect(wikimedia.json).toHaveLength(0);
		},
	);
});
