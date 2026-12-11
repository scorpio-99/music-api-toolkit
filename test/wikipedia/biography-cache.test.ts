import { describe, expect, it, vi } from 'vitest';
import { HttpError, createMemoryCache, type Cache, type CacheWrapOptions } from '../../src/core/index';
import {
	WIKIPEDIA_DE_BIOGRAPHY_CLEANUP,
	WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
	createWikipediaClient,
} from '../../src/wikipedia/index';
import { deferred, flush } from '../core/helpers';
import { extractAnswer, fakeWikimedia, paragraphs, prose, recordingCache, rejectionOf } from './fixtures';

const LONG = prose(4);
const SHORT = 'The Example Band is a rock band from Sampletown.';

describe('getBiography: cache', () => {
	const html = paragraphs(`Jane Example (born 4 April 1998) is a singer. ${LONG}`);

	it('answers a second call without a request', async () => {
		const wikimedia = fakeWikimedia({ action: () => extractAnswer({ title: 'Jane Example', html }) });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client });
		const first = await wikipedia.getBiography({ language: 'en', title: 'Jane Example' });
		const second = await wikipedia.getBiography({ titles: { en: 'Jane_Example' } });
		expect(second?.text).toBe(first?.text);
		expect(wikimedia.actions).toHaveLength(1);
	});

	it('stores the raw extract, so other rules give another text without a request', async () => {
		const wikimedia = fakeWikimedia({ action: () => extractAnswer({ title: 'Jane Example', html }) });
		const cache = recordingCache();
		const neutral = createWikipediaClient({ wikimedia: wikimedia.client, cache });
		const withRules = createWikipediaClient({
			wikimedia: wikimedia.client,
			cache,
			biography: { cleanup: { en: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP } },
		});

		const plain = await neutral.getBiography({ language: 'en', title: 'Jane Example' });
		const cleaned = await withRules.getBiography({ language: 'en', title: 'Jane Example' });

		expect(plain?.text).toBe(`Jane Example (born 4 April 1998) is a singer. ${LONG}`);
		expect(cleaned?.text).toBe(`Jane Example is a singer. ${LONG}`);
		expect(wikimedia.actions).toHaveLength(1);
		expect(cache.writes).toEqual([
			{
				key: 'wikipedia:extract:v1:en:Jane Example:1200:full',
				ttlMs: 7 * 24 * 60 * 60 * 1000,
				value: { title: 'Jane Example', html },
			},
		]);
	});

	it('keys the extract by what changes the answer', async () => {
		const wikimedia = fakeWikimedia({ action: () => extractAnswer({ title: 'T', html }) });
		const cache = recordingCache();
		const intro = createWikipediaClient({
			wikimedia: wikimedia.client,
			cache,
			biography: { introOnly: true, maxChars: 600 },
		});
		await intro.getBiography({ language: 'de', title: 'T' });
		expect(cache.keys()).toEqual(['wikipedia:extract:v1:de:T:600:intro']);
	});

	it('merges the "*" rules with the language ones', async () => {
		const wikimedia = fakeWikimedia({
			action: () =>
				extractAnswer({
					title: 'T',
					html: paragraphs(`Jana (* 1998; bürgerlich Jana Muster) (born 1998) singt. ${LONG}`),
				}),
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			languages: ['de'],
			biography: {
				cleanup: {
					'*': WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
					de: WIKIPEDIA_DE_BIOGRAPHY_CLEANUP,
					fr: { transform: () => '' },
				},
			},
		});
		expect((await wikipedia.getBiography({ titles: { de: 'T' } }))?.text).toBe(`Jana singt. ${LONG}`);
	});

	it('refresh skips the read and writes again', async () => {
		let version = 1;
		const wikimedia = fakeWikimedia({
			action: () => extractAnswer({ title: 'T', html: paragraphs(`Version ${version}. ${LONG}`) }),
		});
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache });

		await wikipedia.getBiography({ language: 'en', title: 'T' });
		version = 2;
		const refreshed = await wikipedia.getBiography({ language: 'en', title: 'T' }, { refresh: true });
		const after = await wikipedia.getBiography({ language: 'en', title: 'T' });

		expect(refreshed?.text).toBe(`Version 2. ${LONG}`);
		expect(after?.text).toBe(`Version 2. ${LONG}`);
		expect(wikimedia.actions).toHaveLength(2);
		expect(cache.writes).toHaveLength(2);
	});

	describe('a failed read is never answered from a stored copy', () => {
		const failure = new HttpError('synthetic', {
			provider: 'wikimedia',
			status: 503,
			url: 'https://en.wikipedia.org/w/api.php',
		});

		/** A client over the default cache whose article can be switched to failing. */
		function switchable(first: unknown, cache?: Cache) {
			let answer: unknown = first;
			const wikimedia = fakeWikimedia({
				action: () => {
					if (answer instanceof Error) throw answer;
					return answer;
				},
			});
			const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache });
			return { wikimedia, wikipedia, set: (next: unknown) => (answer = next) };
		}

		it('a failed refresh rejects although a text is stored', async () => {
			const world = switchable(extractAnswer({ title: 'T', html: paragraphs(LONG) }));
			expect((await world.wikipedia.getBiography({ language: 'en', title: 'T' }))?.text).toBe(LONG);

			world.set(failure);
			expect(
				await rejectionOf(
					world.wikipedia.getBiography({ language: 'en', title: 'T' }, { refresh: true }),
				),
			).toBe(failure);
			// Every refresh asks again; none is answered from the copy the first one skipped.
			expect(
				await rejectionOf(
					world.wikipedia.getBiography({ language: 'en', title: 'T' }, { refresh: true }),
				),
			).toBe(failure);
			expect(world.wikimedia.actions).toHaveLength(3);
		});

		it('a failed refresh rejects although a miss is remembered', async () => {
			const world = switchable(extractAnswer({ title: 'T', missing: true }));
			expect(await world.wikipedia.getBiography({ language: 'en', title: 'T' })).toBeNull();

			world.set(failure);
			expect(
				await rejectionOf(
					world.wikipedia.getBiography({ language: 'en', title: 'T' }, { refresh: true }),
				),
			).toBe(failure);
		});

		it('a failed refresh of the first language does not hand out the second', async () => {
			let failing = false;
			const wikimedia = fakeWikimedia({
				action: (call) => {
					if (failing && call.host === 'en.wikipedia.org') throw failure;
					return extractAnswer({ title: 'T', html: paragraphs(SHORT) });
				},
			});
			const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, languages: ['en', 'de'] });
			await wikipedia.getBiography({ titles: { en: 'A', de: 'B' } });
			failing = true;
			expect(
				await rejectionOf(
					wikipedia.getBiography({ titles: { en: 'A', de: 'B' } }, { refresh: true }),
				),
			).toBe(failure);
		});

		it('an expired text does not answer a failure without refresh either', async () => {
			vi.useFakeTimers();
			try {
				const world = switchable(
					extractAnswer({ title: 'T', html: paragraphs(LONG) }),
					createMemoryCache(),
				);
				await world.wikipedia.getBiography({ language: 'en', title: 'T' });
				world.set(failure);
				// Inside the TTL the stored text is the answer and nothing is asked.
				expect((await world.wikipedia.getBiography({ language: 'en', title: 'T' }))?.text).toBe(LONG);
				expect(world.wikimedia.actions).toHaveLength(1);

				vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000 + 1);
				expect(await rejectionOf(world.wikipedia.getBiography({ language: 'en', title: 'T' }))).toBe(
					failure,
				);
			} finally {
				vi.useRealTimers();
			}
		});

		it('tells the cache so on every read', async () => {
			const seen: CacheWrapOptions<unknown>[] = [];
			const inner = recordingCache();
			const cache: Cache = {
				...inner,
				wrap: (key, ttlMs, fetcher, options) => {
					if (options !== undefined) seen.push(options as CacheWrapOptions<unknown>);
					return inner.wrap(key, ttlMs, fetcher, options);
				},
			};
			const world = switchable(extractAnswer({ title: 'T', html: paragraphs(LONG) }), cache);
			await world.wikipedia.getBiography({ language: 'en', title: 'T' });
			await world.wikipedia.getBiography({ language: 'en', title: 'T' }, { refresh: true });
			expect(seen.map((options) => options.refresh)).toEqual([false, true]);
			for (const options of seen) {
				expect(options.staleIfError?.(failure, 0, { title: 'T', html: 'x' })).toBe(false);
			}
		});
	});

	it.each([
		['the default cache', undefined],
		['no cache at all', false as const],
	])('two concurrent calls share one request with %s', async (_name, cache) => {
		const gate = deferred<unknown>();
		const wikimedia = fakeWikimedia({ action: () => gate.promise });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache });

		const first = wikipedia.getBiography({ language: 'en', title: 'T' });
		const second = wikipedia.getBiography({ titles: { en: 'T' } });
		await flush();
		expect(wikimedia.actions).toHaveLength(1);

		gate.resolve(extractAnswer({ title: 'T', html: paragraphs(LONG) }));
		expect((await first)?.text).toBe(LONG);
		expect((await second)?.text).toBe(LONG);
		expect(wikimedia.actions).toHaveLength(1);
	});

	it('without a cache every call asks again', async () => {
		const wikimedia = fakeWikimedia({
			action: () => extractAnswer({ title: 'T', html: paragraphs(LONG) }),
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache: false });
		await wikipedia.getBiography({ language: 'en', title: 'T' });
		await wikipedia.getBiography({ language: 'en', title: 'T' });
		expect(wikimedia.actions).toHaveLength(2);
	});
});
