import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, createQueueTicket, isQueueTicket } from '../../src/core/internal';
import { createWikimediaClient } from '../../src/wikimedia/index';
import { createWikipediaClient, type WikipediaArticle } from '../../src/wikipedia/index';
import { fakeResponse } from '../core/helpers';
import { at, daysBetween, extractAnswer, fakeWikimedia, pageviewAnswer, paragraphs, prose } from './fixtures';

const NOW = at('2026-10-26T12:00:00Z');
const START = Date.parse('2030-01-01T00:00:00Z');
const DAY_MS = 86_400_000;
const EN: WikipediaArticle = { language: 'en', title: 'The Example Band' };
const DE: WikipediaArticle = { language: 'de', title: 'Beispielband' };
const FR: WikipediaArticle = { language: 'fr', title: 'Groupe exemple' };
/** Every day of the last months, 100 views each: enough for any spike window. */
const DAYS = pageviewAnswer(daysBetween('20260601', '20261025').map((day) => [day, 100] as const));
const MONTHS = pageviewAnswer([
	['2026080100', 10],
	['2026090100', 20],
]);

afterEach(() => {
	vi.useRealTimers();
});

describe('one ticket per call', () => {
	it('hands the same ticket of its own to every edition of a total, and a new one to the next call', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		await wikipedia.getPageviewTotal([EN, DE, FR]);
		await wikipedia.getPageviewTotal([EN, DE, FR], { totalStore: 'total', refresh: true });
		const tickets = wikimedia.json.map((call) => call.options?.ticket);
		expect(tickets).toHaveLength(6);
		expect(tickets.every(isQueueTicket)).toBe(true);
		expect(new Set(tickets.slice(0, 3)).size).toBe(1);
		expect(new Set(tickets.slice(3)).size).toBe(1);
		expect(tickets[0]).not.toBe(tickets[3]);
	});

	it("takes the caller's ticket and queue bound to every request of every read", async () => {
		const wikimedia = fakeWikimedia({
			json: (call) => (call.url.includes('/daily/') ? DAYS : MONTHS),
			action: () => extractAnswer({ title: 'T', html: paragraphs(prose(30)) }),
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		const ticket = createQueueTicket();
		const options = { ticket, maxQueueMs: 2_000, priority: 'low' } as const;
		await wikipedia.getBiography(
			{ titles: { de: 'Beispielband', en: 'The Example Band' }, languages: ['de', 'en'] },
			options,
		);
		await wikipedia.getPageviews(EN, options);
		await wikipedia.getPageviewTotal([EN, DE], { ...options, refresh: true });
		await wikipedia.getPageviewSpike([EN, DE], options);
		const all = [...wikimedia.actions, ...wikimedia.json].map((call) => call.options);
		expect(all.length).toBeGreaterThanOrEqual(6);
		for (const sent of all) expect(sent).toEqual({ priority: 'low', ticket, maxQueueMs: 2_000 });
	});

	it('passes maxQueueMs false through as "no bound"', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		await wikipedia.getPageviews(EN, { maxQueueMs: false });
		expect(wikimedia.json[0]?.options).toMatchObject({ maxQueueMs: false });
	});

	it.each([
		['a ticket that is no ticket', { ticket: { kind: 'other' } }, TypeError],
		['maxQueueMs 0', { maxQueueMs: 0 }, RangeError],
		['a negative maxQueueMs', { maxQueueMs: -5 }, RangeError],
		['maxQueueMs NaN', { maxQueueMs: Number.NaN }, RangeError],
		['maxQueueMs true', { maxQueueMs: true }, RangeError],
		['maxQueueMs null', { maxQueueMs: null }, RangeError],
	])('refuses %s on every read, before any request', async (_what, given, kind) => {
		const wikimedia = fakeWikimedia({
			json: () => MONTHS,
			action: () => extractAnswer({ title: 'T', html: '' }),
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		const options = given as never;
		await expect(wikipedia.getBiography(EN, options)).rejects.toBeInstanceOf(kind);
		await expect(wikipedia.getPageviews(EN, options)).rejects.toBeInstanceOf(kind);
		await expect(wikipedia.getPageviewTotal([EN], options)).rejects.toBeInstanceOf(kind);
		await expect(wikipedia.getPageviewSpike([EN], options)).rejects.toBeInstanceOf(kind);
		expect(wikimedia.actions).toEqual([]);
		expect(wikimedia.json).toEqual([]);
	});
});

describe('calls issued together on the shipped limits', () => {
	it('finish one after the other instead of all in the last stretch', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(START);
		const wikimedia = createWikimediaClient({
			userAgent: 'example-app/1.0 (https://example.org/contact)',
			fetch: () =>
				new Promise((resolve) => {
					setTimeout(() => resolve(fakeResponse({ body: MONTHS })), 100);
				}),
		});
		const wikipedia = createWikipediaClient({ wikimedia, now: () => NOW });
		const finished: number[] = [];
		const calls = Array.from({ length: 20 }, (_, index) =>
			wikipedia
				.getPageviewTotal(
					['en', 'de', 'fr'].map((lang) => ({ language: lang, title: `Example artist ${index}` })),
				)
				.then(() => finished.push(Date.now() - START)),
		);
		await vi.advanceTimersByTimeAsync(120_000);
		await Promise.all(calls);
		finished.sort((a, b) => a - b);
		// Three requests on the metrics lane, 250 ms apart: the first call is done within its own
		// turns. Interleaved request by request, it would end after about 40 of the 60 requests.
		expect(finished[0]).toBeLessThan(2_000);
		expect(finished[19]).toBeGreaterThan(14_000);
	});
});

describe('the spike options', () => {
	it('are read once per call', async () => {
		const wikimedia = fakeWikimedia({ json: () => DAYS });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		let reads = 0;
		const options = {
			get recentDays() {
				reads++;
				return 7;
			},
		};
		await wikipedia.getPageviewSpike([EN], options);
		expect(reads).toBe(1);
	});
});

describe('the default cache', () => {
	it('keeps a series for as long as ttl.maxStaleMs lets it answer a failure', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		let down = false;
		const wikimedia = fakeWikimedia({
			json: () => {
				if (down) throw new Error('the metrics endpoint is down');
				return MONTHS;
			},
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			staleOnError: 'reads',
			ttl: { maxStaleMs: 60 * DAY_MS },
			now: () => NOW,
		});
		const fresh = await wikipedia.getPageviews(EN);
		down = true;
		vi.setSystemTime(NOW + 45 * DAY_MS);
		await expect(wikipedia.getPageviews(EN)).resolves.toEqual(fresh);
	});

	it('names the client when the given cache is no cache', () => {
		let caught: unknown;
		try {
			createWikipediaClient({ wikimedia: fakeWikimedia().client, cache: [] as never });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(ConfigError);
		expect(caught).toMatchObject({ provider: 'wikipedia' });
		expect((caught as Error).message).toMatch(/^wikipedia: /);
	});
});
