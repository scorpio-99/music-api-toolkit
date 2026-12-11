import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError } from '../../src/core/index';
import * as wikipediaModule from '../../src/wikipedia/index';
import { createWikipediaClient, type WikipediaClientConfig } from '../../src/wikipedia/index';
import { DAY_MS, deferred, expectNoUnhandledRejection, flush } from '../core/helpers';
import {
	at,
	extractAnswer,
	fakeWikimedia,
	pageviewAnswer,
	paragraphs,
	prose,
	recordingCache,
	textWorld,
} from './fixtures';

const NOW = at('2026-10-26T12:00:00Z');

afterEach(() => {
	vi.restoreAllMocks();
});

describe('createWikipediaClient', () => {
	it('throws ConfigError without a Wikimedia client', () => {
		expect(() => createWikipediaClient({} as WikipediaClientConfig)).toThrow(ConfigError);
		expect(() => createWikipediaClient(undefined as unknown as WikipediaClientConfig)).toThrow(
			ConfigError,
		);
		expect(() =>
			createWikipediaClient({ wikimedia: { action: () => {} } } as unknown as WikipediaClientConfig),
		).toThrow(/wikimedia/);
	});

	it.each<[string, unknown]>([
		['no Wikimedia client', {}],
		['an uppercase language', { languages: ['EN'] }],
		['an empty language list', { languages: [] }],
		['a zero extract length', { biography: { maxChars: 0 } }],
		['a fractional extract length', { biography: { maxChars: 1.5 } }],
		['a negative minimum length', { biography: { minLength: -1 } }],
		['an empty sentence terminator', { biography: { sentenceTerminators: ['.', ''] } }],
		['a negative TTL', { ttl: { biographyMs: -1 } }],
		['a TTL of null', { ttl: { pageviewsMonthlyMs: null } }],
		['an infinite TTL', { ttl: { biographyMs: Number.POSITIVE_INFINITY } }],
		['a negative miss TTL', { ttl: { biographyMissMs: -1 } }],
		['a pageview TTL that is no number', { ttl: { pageviewsDailyMs: Number.NaN } }],
		['an unknown agent', { pageviews: { agent: 'robot' } }],
		['a negative day publishing lag', { pageviews: { dayPublishLagDays: -1 } }],
		['a negative month publishing lag', { pageviews: { monthPublishLagDays: -1 } }],
		['an unknown access', { pageviews: { access: 'tablet' } }],
		['a malformed default window', { pageviews: { window: { kind: 'months', count: 0 } } }],
		['a clock that is no function', { now: 5 }],
	])('throws a ConfigError naming its provider for %s', (name, extra) => {
		const wikimedia = name === 'no Wikimedia client' ? {} : { wikimedia: fakeWikimedia().client };
		let thrown: unknown;
		try {
			createWikipediaClient({ ...wikimedia, ...(extra as object) } as WikipediaClientConfig);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(ConfigError);
		expect((thrown as ConfigError).provider).toBe('wikipedia');
	});

	it('sends nothing at construction', () => {
		const wikimedia = fakeWikimedia();
		createWikipediaClient({ wikimedia: wikimedia.client });
		expect(wikimedia.actions).toEqual([]);
		expect(wikimedia.json).toEqual([]);
	});

	it('passes the default TTLs to the cache', async () => {
		const wikimedia = fakeWikimedia({
			action: (call) =>
				call.params.titles === 'Missing'
					? extractAnswer({ title: 'Missing', missing: true })
					: extractAnswer({ title: 'T', html: paragraphs(prose(4)) }),
			json: () => pageviewAnswer([['20260901', 5]]),
		});
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache, now: () => NOW });

		await wikipedia.getBiography({ language: 'en', title: 'T' });
		await wikipedia.getBiography({ language: 'en', title: 'Missing' });
		await wikipedia.getPageviews({ language: 'en', title: 'T' });
		await wikipedia.getPageviews({ language: 'en', title: 'T' }, { window: { kind: 'days', count: 7 } });

		expect(cache.writes.map((write) => write.ttlMs)).toEqual([
			7 * DAY_MS,
			7 * DAY_MS,
			7 * DAY_MS,
			DAY_MS,
		]);
		expect(cache.keys().every((key) => key.startsWith('wikipedia:'))).toBe(true);
	});

	it('takes the TTLs from the configuration', async () => {
		const wikimedia = fakeWikimedia({ json: () => pageviewAnswer([]) });
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			cache,
			now: () => NOW,
			ttl: { pageviewsMonthlyMs: 111, pageviewsDailyMs: 222 },
		});
		await wikipedia.getPageviews({ language: 'en', title: 'T' });
		await wikipedia.getPageviews({ language: 'en', title: 'T' }, { window: { kind: 'days', count: 7 } });
		expect(cache.writes.map((write) => write.ttlMs)).toEqual([111, 222]);
	});

	it('two clients share neither stored answers nor requests in flight', async () => {
		const gates = [deferred<unknown>(), deferred<unknown>()];
		const wikimedia = fakeWikimedia({ json: (_call, index) => gates[index]?.promise });
		const first = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		const second = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });

		const one = first.getPageviews({ language: 'en', title: 'T' });
		const two = second.getPageviews({ language: 'en', title: 'T' });
		await flush();
		expect(wikimedia.json).toHaveLength(2);

		gates[0]?.resolve(pageviewAnswer([['20260901', 1]]));
		gates[1]?.resolve(pageviewAnswer([['20260901', 2]]));
		expect((await one).total).toBe(1);
		expect((await two).total).toBe(2);
		// Each answers from its own store afterwards.
		expect((await first.getPageviews({ language: 'en', title: 'T' })).total).toBe(1);
		expect((await second.getPageviews({ language: 'en', title: 'T' })).total).toBe(2);
		expect(wikimedia.json).toHaveLength(2);
	});

	it('is silent by default and reports through the given logger', async () => {
		const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const wikimedia = fakeWikimedia({
			action: () => extractAnswer({ title: 'T', missing: true }),
			json: () => null,
		});

		const silent = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		await silent.getBiography({ language: 'en', title: 'T' });
		await silent.getPageviews({ language: 'en', title: 'T' });
		expect(debug).not.toHaveBeenCalled();
		expect(warn).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();

		const messages: string[] = [];
		const logged = createWikipediaClient({
			wikimedia: wikimedia.client,
			now: () => NOW,
			logger: { debug: (message) => messages.push(message), warn: () => {} },
		});
		await logged.getBiography({ language: 'en', title: 'T' });
		await logged.getPageviews({ language: 'en', title: 'T' });
		expect(messages).toHaveLength(2);
	});

	it('uses the wall clock when none is given', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		try {
			const wikimedia = fakeWikimedia({ json: () => pageviewAnswer([]) });
			const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client });
			expect((await wikipedia.getPageviews({ language: 'en', title: 'T' })).window.end).toBe(
				'20260930',
			);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('the module surface', () => {
	it('exports the documented values', () => {
		expect(Object.keys(wikipediaModule).sort()).toEqual([
			'WIKIMEDIA_PAGEVIEWS_LICENSE',
			'WIKIPEDIA_DE_BIOGRAPHY_CLEANUP',
			'WIKIPEDIA_EN_BIOGRAPHY_CLEANUP',
			'WIKIPEDIA_PAGEVIEWS_FIRST_DAY',
			'WIKIPEDIA_TEXT_LICENSE',
			'cleanWikipediaBiographyExtract',
			'createWikipediaClient',
			'measureWikipediaPageviewSpike',
			'mergeWikipediaCleanupRules',
			'resolveWikipediaPageviewWindow',
			'wikipediaArticleUrl',
		]);
	});
});

describe('callbacks of the caller', () => {
	it('a transform that throws or returns no string leaves the text and is reported', async () => {
		const warnings: string[] = [];
		const { wikipedia } = textWorld({
			logger: { debug: () => {}, warn: (message) => warnings.push(message) },
			biography: {
				cleanup: {
					en: {
						transform: () => {
							throw new Error('synthetic');
						},
					},
					de: { transform: () => 7 as unknown as string },
				},
			},
		});
		const plain = (await textWorld().wikipedia.getBiography({ language: 'en', title: 'T' }))?.text;
		expect(plain).toBeTruthy();
		expect((await wikipedia.getBiography({ language: 'en', title: 'T' }))?.text).toBe(plain);
		expect((await wikipedia.getBiography({ language: 'de', title: 'T' }))?.text).toBe(plain);
		expect(warnings).toEqual([
			'wikipedia: `cleanup.transform` threw; text left as it was',
			'wikipedia: `cleanup.transform` returned no string; text left as it was',
		]);
	});

	it('a logger that throws or rejects neither fails a read nor leaves a rejection behind', async () => {
		await expectNoUnhandledRejection(async () => {
			for (const logger of [
				{
					debug: () => {
						throw new Error('synthetic logger');
					},
					warn: () => {
						throw new Error('synthetic logger');
					},
				},
				{
					debug: () => Promise.reject(new Error('synthetic logger')) as unknown as void,
					warn: () => Promise.reject(new Error('synthetic logger')) as unknown as void,
				},
			]) {
				const wikimedia = fakeWikimedia({
					// A missing page is logged at `debug`, an invalid title at `warn`.
					action: (call) =>
						extractAnswer({
							title: call.params.titles ?? '',
							missing: call.params.titles === 'Missing',
							invalid: call.params.titles === 'Invalid',
						}),
					// No data for the title is logged at `debug`.
					json: () => null,
				});
				const wikipedia = createWikipediaClient({
					wikimedia: wikimedia.client,
					now: () => NOW,
					logger,
				});
				expect(await wikipedia.getBiography({ language: 'en', title: 'Missing' })).toBeNull();
				expect(await wikipedia.getBiography({ language: 'en', title: 'Invalid' })).toBeNull();
				expect((await wikipedia.getPageviews({ language: 'en', title: 'T' })).total).toBe(0);
			}
		});
	});
});
