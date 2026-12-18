import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	DEFAULT_MEMORY_CACHE_MAX_BYTES,
	createMemoryCache,
	neverStale,
	resolveCache,
	type Cache,
} from '../../src/core/internal';
import { DAY_MS, HOUR_MS, MINUTE_MS, deferred } from './helpers';

/** A fetcher answering with the given values in turn; an `Error` is thrown instead. */
function sequence<T>(...answers: (T | Error)[]) {
	let call = 0;
	return vi.fn(async (): Promise<T> => {
		const answer = answers[Math.min(call++, answers.length - 1)];
		if (answer instanceof Error) throw answer;
		return answer as T;
	});
}

describe('memory cache', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('a second read within the TTL does not fetch', async () => {
		const cache = createMemoryCache();
		const fetcher = sequence('a', 'b');
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBe('a');
		vi.advanceTimersByTime(HOUR_MS - 1);
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBe('a');
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it('a read after the TTL fetches again', async () => {
		const cache = createMemoryCache();
		const fetcher = sequence('a', 'b');
		await cache.wrap('k', HOUR_MS, fetcher);
		vi.advanceTimersByTime(HOUR_MS);
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBe('b');
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it('concurrent reads share one fetch', async () => {
		const cache = createMemoryCache();
		const gate = deferred<{ id: number }>();
		const fetcher = vi.fn(() => gate.promise);
		const reads = [
			cache.wrap('k', HOUR_MS, fetcher),
			cache.wrap('k', HOUR_MS, fetcher),
			cache.wrap('k', HOUR_MS, fetcher),
		];
		const value = { id: 1 };
		gate.resolve(value);
		const results = await Promise.all(reads);
		expect(fetcher).toHaveBeenCalledTimes(1);
		for (const result of results) expect(result).toBe(value);
	});

	it('the in-flight entry is registered synchronously', () => {
		const cache = createMemoryCache();
		const first = vi.fn(() => new Promise<string>(() => {}));
		const second = vi.fn(() => new Promise<string>(() => {}));
		// Same tick, no microtask in between: the second call must already see the first.
		const a = cache.wrap('k', HOUR_MS, first);
		const b = cache.wrap('k', HOUR_MS, second);
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).not.toHaveBeenCalled();
		// Each caller has an answer of its own: a failure is put to each caller's own rule.
		void a;
		void b;
	});

	it('a rejected fetch stores nothing', async () => {
		const cache = createMemoryCache();
		const failure = new Error('HTTP 503');
		const fetcher = sequence<string>(failure, 'a');
		await expect(cache.wrap('k', HOUR_MS, fetcher)).rejects.toBe(failure);
		expect(await cache.peek('k')).toBeNull();
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBe('a');
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it('a fetcher that throws synchronously rejects and stores nothing', async () => {
		const cache = createMemoryCache();
		const failure = new Error('sync');
		const throwing = vi.fn((): Promise<string> => {
			throw failure;
		});
		const result = cache.wrap('k', HOUR_MS, throwing);
		await expect(result).rejects.toBe(failure);
		expect(await cache.peek('k')).toBeNull();
		expect(await cache.wrap('k', HOUR_MS, sequence('a'))).toBe('a');
	});

	it('null is stored as a miss', async () => {
		const cache = createMemoryCache();
		const fetcher = sequence<string | null>(null, 'a');
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBeNull();
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBeNull();
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(await cache.peek('k')).toEqual({ value: null, ageMs: 0 });
	});

	it('a failed fetch after expiry is answered by the kept copy', async () => {
		const cache = createMemoryCache();
		const fetcher = sequence<string>('a', new Error('offline'));
		await cache.wrap('k', HOUR_MS, fetcher);
		vi.advanceTimersByTime(2 * HOUR_MS);
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBe('a');
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it('that copy is held five minutes, then the network is asked again', async () => {
		const cache = createMemoryCache();
		const fetcher = sequence<string>('a', new Error('offline'), 'b');
		await cache.wrap('k', HOUR_MS, fetcher);
		vi.advanceTimersByTime(2 * HOUR_MS);
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBe('a');

		vi.advanceTimersByTime(5 * MINUTE_MS - 1);
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBe('a');
		expect(fetcher).toHaveBeenCalledTimes(2);
		// The held copy keeps the age of the kept one.
		expect((await cache.peek('k'))?.ageMs).toBe(2 * HOUR_MS + 5 * MINUTE_MS - 1);

		vi.advanceTimersByTime(1);
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBe('b');
		expect(fetcher).toHaveBeenCalledTimes(3);

		// With a TTL below five minutes the copy is held for the TTL only.
		const short = sequence<string>('a', new Error('offline'), 'b');
		await cache.wrap('short', MINUTE_MS, short);
		vi.advanceTimersByTime(MINUTE_MS);
		expect(await cache.wrap('short', MINUTE_MS, short)).toBe('a');
		vi.advanceTimersByTime(MINUTE_MS - 1);
		expect(await cache.wrap('short', MINUTE_MS, short)).toBe('a');
		expect(short).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(1);
		expect(await cache.wrap('short', MINUTE_MS, short)).toBe('b');
	});

	it('a kept copy older than maxStaleMs does not answer; the error propagates', async () => {
		const cache = createMemoryCache({ maxStaleMs: DAY_MS });
		const failure = new Error('offline');
		const fetcher = sequence<string>('a', failure);
		await cache.wrap('k', HOUR_MS, fetcher);
		vi.advanceTimersByTime(DAY_MS + 1);
		await expect(cache.wrap('k', HOUR_MS, fetcher)).rejects.toBe(failure);

		// At exactly the bound it still answers; the default bound is thirty days.
		const byDefault = createMemoryCache();
		const second = sequence<string>('a', failure);
		await byDefault.wrap('k', HOUR_MS, second);
		vi.advanceTimersByTime(30 * DAY_MS);
		expect(await byDefault.wrap('k', MINUTE_MS, second)).toBe('a');
		vi.advanceTimersByTime(MINUTE_MS);
		await expect(byDefault.wrap('k', MINUTE_MS, second)).rejects.toBe(failure);
	});

	it('a kept null or undefined does not answer a failure', async () => {
		for (const miss of [null, undefined]) {
			const cache = createMemoryCache();
			const failure = new Error('offline');
			const fetcher = sequence<string | null | undefined>(miss, failure);
			await cache.wrap('k', HOUR_MS, fetcher);
			vi.advanceTimersByTime(HOUR_MS);
			await expect(cache.wrap('k', HOUR_MS, fetcher), String(miss)).rejects.toBe(failure);
		}
	});

	it('persist false: no stale answer after expiry, the error propagates', async () => {
		const cache = createMemoryCache();
		const failure = new Error('offline');
		const fetcher = sequence<string>('a', failure);
		expect(await cache.wrap('k', HOUR_MS, fetcher, { persist: false })).toBe('a');
		expect(await cache.wrap('k', HOUR_MS, fetcher, { persist: false })).toBe('a');
		vi.advanceTimersByTime(HOUR_MS);
		await expect(cache.wrap('k', HOUR_MS, fetcher, { persist: false })).rejects.toBe(failure);
	});

	it('shouldPersist false: the value is served within the TTL', async () => {
		const cache = createMemoryCache();
		const fetcher = sequence<string[]>([], ['late']);
		const options = { shouldPersist: (value: string[]) => value.length > 0 };
		expect(await cache.wrap('k', HOUR_MS, fetcher, options)).toEqual([]);
		vi.advanceTimersByTime(HOUR_MS - 1);
		expect(await cache.wrap('k', HOUR_MS, fetcher, options)).toEqual([]);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it('shouldPersist false: a later failure is answered by the older kept copy, not the unkept value', async () => {
		const cache = createMemoryCache();
		const failure = new Error('offline');
		const fetcher = sequence<string[]>(['real'], [], failure);
		const options = { shouldPersist: (value: string[]) => value.length > 0 };
		expect(await cache.wrap('k', HOUR_MS, fetcher, options)).toEqual(['real']);
		vi.advanceTimersByTime(HOUR_MS);
		expect(await cache.wrap('k', HOUR_MS, fetcher, options)).toEqual([]);
		vi.advanceTimersByTime(HOUR_MS);
		expect(await cache.wrap('k', HOUR_MS, fetcher, options)).toEqual(['real']);
		expect(fetcher).toHaveBeenCalledTimes(3);

		// With nothing kept underneath, the unkept value does not answer either.
		const empty = sequence<string[]>([], failure);
		await cache.wrap('empty', HOUR_MS, empty, options);
		vi.advanceTimersByTime(HOUR_MS);
		await expect(cache.wrap('empty', HOUR_MS, empty, options)).rejects.toBe(failure);
	});

	it('refresh skips a fresh entry: the fetcher runs', async () => {
		const cache = createMemoryCache();
		const fetcher = sequence('a', 'b');
		await cache.wrap('k', HOUR_MS, fetcher);
		expect(await cache.wrap('k', HOUR_MS, fetcher, { refresh: true })).toBe('b');
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it('refresh success replaces the stored value', async () => {
		const cache = createMemoryCache();
		const fetcher = sequence<string>('a', 'b', new Error('offline'));
		await cache.wrap('k', HOUR_MS, fetcher);
		vi.advanceTimersByTime(MINUTE_MS);
		await cache.wrap('k', HOUR_MS, fetcher, { refresh: true });
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBe('b');
		expect(await cache.peek('k')).toEqual({ value: 'b', ageMs: 0 });
		// The kept copy was replaced too: it is what answers the next failure.
		vi.advanceTimersByTime(HOUR_MS);
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBe('b');
		expect(fetcher).toHaveBeenCalledTimes(3);
	});

	it('refresh failure is answered by the kept copy, which stays', async () => {
		const cache = createMemoryCache();
		const fetcher = sequence<string>('a', new Error('offline'));
		await cache.wrap('k', HOUR_MS, fetcher);
		expect(await cache.wrap('k', HOUR_MS, fetcher, { refresh: true })).toBe('a');
		expect(await cache.wrap('k', HOUR_MS, fetcher, { refresh: true })).toBe('a');
		expect(fetcher).toHaveBeenCalledTimes(3);
		expect((await cache.peek('k'))?.value).toBe('a');
	});

	it('refresh failure with no kept copy is answered by the skipped fresh copy', async () => {
		const cache = createMemoryCache();
		const fetcher = sequence<string>('a', new Error('offline'));
		await cache.wrap('k', HOUR_MS, fetcher, { persist: false });
		expect(await cache.wrap('k', HOUR_MS, fetcher, { persist: false, refresh: true })).toBe('a');
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it('refresh failure prefers the kept copy over a different skipped fresh copy', async () => {
		const cache = createMemoryCache();
		const fetcher = sequence<string[]>(['kept'], [], new Error('offline'));
		const options = { shouldPersist: (value: string[]) => value.length > 0 };
		await cache.wrap('k', HOUR_MS, fetcher, options);
		vi.advanceTimersByTime(HOUR_MS);
		// Fresh is now the unkept empty list, the kept copy underneath is the older real one.
		expect(await cache.wrap('k', HOUR_MS, fetcher, options)).toEqual([]);
		expect(await cache.wrap('k', HOUR_MS, fetcher, { ...options, refresh: true })).toEqual(['kept']);
	});

	it('refresh joins a non-refresh fetch already in flight: one fetcher call', async () => {
		const cache = createMemoryCache();
		const gate = deferred<string>();
		const first = vi.fn(() => gate.promise);
		const second = vi.fn(async () => 'other');
		const plain = cache.wrap('k', HOUR_MS, first);
		const refreshed = cache.wrap('k', HOUR_MS, second, { refresh: true });
		gate.resolve('a');
		expect(await plain).toBe('a');
		expect(await refreshed).toBe('a');
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).not.toHaveBeenCalled();
	});

	it("refresh with nothing held rejects with the fetcher's error unchanged", async () => {
		const cache = createMemoryCache();
		const failure = new Error('offline');
		await expect(cache.wrap('k', HOUR_MS, sequence<string>(failure), { refresh: true })).rejects.toBe(
			failure,
		);
	});

	it('peek returns value and age without fetching', async () => {
		const cache = createMemoryCache();
		const value = { id: 'a' };
		await cache.wrap('k', HOUR_MS, sequence(value));
		vi.advanceTimersByTime(90_000);
		const peeked = await cache.peek<{ id: string }>('k');
		expect(peeked?.value).toBe(value);
		expect(peeked?.ageMs).toBe(90_000);
	});

	it('peek returns a copy past its TTL', async () => {
		const cache = createMemoryCache();
		await cache.wrap('k', HOUR_MS, sequence('a'));
		vi.advanceTimersByTime(3 * HOUR_MS);
		expect(await cache.peek('k')).toEqual({ value: 'a', ageMs: 3 * HOUR_MS });
	});

	it('peek returns null for an unknown key and past maxStaleMs', async () => {
		const cache = createMemoryCache({ maxStaleMs: DAY_MS });
		expect(await cache.peek('unknown')).toBeNull();
		await cache.wrap('k', HOUR_MS, sequence('a'));
		vi.advanceTimersByTime(DAY_MS);
		expect(await cache.peek('k')).not.toBeNull();
		vi.advanceTimersByTime(1);
		expect(await cache.peek('k')).toBeNull();
	});

	it('peek does not count as a use', async () => {
		const cache = createMemoryCache({ maxEntries: 2 });
		await cache.wrap('a', HOUR_MS, sequence('a'));
		await cache.wrap('b', HOUR_MS, sequence('b'));
		await cache.peek('a');
		await cache.wrap('c', HOUR_MS, sequence('c'));
		expect(await cache.peek('a')).toBeNull();
		expect(await cache.peek('b')).not.toBeNull();
	});

	it('the least recently used entry is evicted at the cap', async () => {
		const cache = createMemoryCache({ maxEntries: 2 });
		await cache.wrap('a', HOUR_MS, sequence('a'));
		await cache.wrap('b', HOUR_MS, sequence('b'));
		await cache.wrap('c', HOUR_MS, sequence('c'));
		expect(await cache.peek('a')).toBeNull();
		expect((await cache.peek('b'))?.value).toBe('b');
		expect((await cache.peek('c'))?.value).toBe('c');
		// Fresh and kept go together: nothing of the evicted key answers a failure.
		const failure = new Error('offline');
		await expect(cache.wrap('a', HOUR_MS, sequence<string>(failure))).rejects.toBe(failure);
	});

	it('a hit protects an entry from eviction', async () => {
		const cache = createMemoryCache({ maxEntries: 2 });
		await cache.wrap('a', HOUR_MS, sequence('a'));
		await cache.wrap('b', HOUR_MS, sequence('b'));
		await cache.wrap('a', HOUR_MS, sequence('never'));
		await cache.wrap('c', HOUR_MS, sequence('c'));
		expect((await cache.peek('a'))?.value).toBe('a');
		expect(await cache.peek('b')).toBeNull();
	});

	it('clear(prefixes) removes matching keys only', async () => {
		const cache = createMemoryCache();
		for (const key of ['a:1:x', 'a:1:y', 'a:12:x', 'b:1:x'])
			await cache.wrap(key, HOUR_MS, sequence(key));
		cache.clear(['a:1:']);
		expect(await cache.peek('a:1:x')).toBeNull();
		expect(await cache.peek('a:1:y')).toBeNull();
		expect(await cache.peek('a:12:x')).not.toBeNull();
		expect(await cache.peek('b:1:x')).not.toBeNull();
		cache.clear(['a:12:', 'b:']);
		expect(await cache.peek('a:12:x')).toBeNull();
		expect(await cache.peek('b:1:x')).toBeNull();
		cache.clear([]);
	});

	it('clear(prefixes) leaves a flight joinable and its landing is stored', async () => {
		const cache = createMemoryCache();
		const gate = deferred<string>();
		const first = vi.fn(() => gate.promise);
		const second = vi.fn(async () => 'other');
		const before = cache.wrap('a:1:x', HOUR_MS, first);
		cache.clear(['a:1:']);
		const after = cache.wrap('a:1:x', HOUR_MS, second);
		gate.resolve('a');
		expect(await before).toBe('a');
		expect(await after).toBe('a');
		expect(second).not.toHaveBeenCalled();
		expect((await cache.peek('a:1:x'))?.value).toBe('a');
	});

	it('clear() detaches flights', async () => {
		const cache = createMemoryCache();
		await cache.wrap('other', HOUR_MS, sequence('o'));
		const gate = deferred<string>();
		const before = cache.wrap('k', HOUR_MS, () => gate.promise);
		cache.clear();
		expect(await cache.peek('other')).toBeNull();

		// A caller after the wipe starts its own fetch instead of joining the old one.
		const second = vi.fn(async () => 'new');
		expect(await cache.wrap('k', HOUR_MS, second)).toBe('new');
		expect(second).toHaveBeenCalledTimes(1);

		gate.resolve('old');
		expect(await before).toBe('old');
		// The landing of the detached flight did not overwrite what was stored after the wipe.
		expect((await cache.peek('k'))?.value).toBe('new');

		// A detached flight that fails is not answered from the store.
		const failing = deferred<string>();
		const failure = new Error('offline');
		const detached = cache.wrap('k', HOUR_MS, () => failing.promise, { refresh: true });
		cache.clear();
		await cache.wrap('k', HOUR_MS, sequence('kept'));
		failing.reject(failure);
		await expect(detached).rejects.toBe(failure);
	});

	it("a detached flight landing late does not remove the newer flight's in-flight entry", async () => {
		const cache = createMemoryCache();
		const oldGate = deferred<string>();
		const newGate = deferred<string>();
		const old = cache.wrap('k', HOUR_MS, () => oldGate.promise);
		cache.clear();
		const newer = cache.wrap('k', HOUR_MS, () => newGate.promise);

		oldGate.resolve('old');
		expect(await old).toBe('old');

		// The newer flight is still the one a third caller joins.
		const third = vi.fn(async () => 'third');
		const joined = cache.wrap('k', HOUR_MS, third);
		expect(third).not.toHaveBeenCalled();
		newGate.resolve('new');
		expect(await newer).toBe('new');
		expect(await joined).toBe('new');
		expect((await cache.peek('k'))?.value).toBe('new');
	});

	it('two caches share nothing', async () => {
		const one = createMemoryCache();
		const two = createMemoryCache();
		await one.wrap('k', HOUR_MS, sequence('one'));
		expect(await two.peek('k')).toBeNull();
		const fetcher = sequence('two');
		expect(await two.wrap('k', HOUR_MS, fetcher)).toBe('two');
		expect(fetcher).toHaveBeenCalledTimes(1);
		one.clear();
		expect((await two.peek('k'))?.value).toBe('two');
	});

	it('a non-positive TTL dedupes but stores nothing', async () => {
		const cache = createMemoryCache();
		for (const ttl of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			const gate = deferred<string>();
			const fetcher = vi.fn(() => gate.promise);
			const reads = [cache.wrap('k', ttl, fetcher), cache.wrap('k', ttl, fetcher)];
			gate.resolve('a');
			expect(await Promise.all(reads)).toEqual(['a', 'a']);
			expect(fetcher).toHaveBeenCalledTimes(1);
			expect(await cache.peek('k')).toBeNull();
			const again = sequence('b');
			expect(await cache.wrap('k', ttl, again)).toBe('b');
			expect(again).toHaveBeenCalledTimes(1);
		}
	});

	it('ttlFor picks the TTL from the value', async () => {
		const cache = createMemoryCache();
		const options = { ttlFor: (value: string | null) => (value === null ? MINUTE_MS : DAY_MS) };
		const miss = sequence<string | null>(null, 'found');
		await cache.wrap('miss', HOUR_MS, miss, options);
		vi.advanceTimersByTime(MINUTE_MS);
		expect(await cache.wrap('miss', HOUR_MS, miss, options)).toBe('found');

		vi.advanceTimersByTime(2 * HOUR_MS);
		expect(await cache.wrap('miss', HOUR_MS, miss, options)).toBe('found');
		expect(miss).toHaveBeenCalledTimes(2);

		// A value given no life is not stored at all.
		const unstored = sequence('a', 'b');
		await cache.wrap('none', HOUR_MS, unstored, { ttlFor: () => 0 });
		expect(await cache.peek('none')).toBeNull();
	});

	it('staleIfError decides whether a stored copy answers a failure', async () => {
		const cache = createMemoryCache();
		const denied = new Error('HTTP 401');
		const offline = new Error('offline');
		const seen: [unknown, number][] = [];
		const options = {
			staleIfError: (error: unknown, ageMs: number) => {
				seen.push([error, ageMs]);
				return error !== denied && ageMs <= DAY_MS;
			},
		};
		const fetcher = sequence<string>('a', offline, denied, offline, offline);
		await cache.wrap('k', MINUTE_MS, fetcher, options);

		vi.advanceTimersByTime(HOUR_MS);
		expect(await cache.wrap('k', MINUTE_MS, fetcher, options)).toBe('a');
		expect(seen).toEqual([[offline, HOUR_MS]]);

		vi.advanceTimersByTime(HOUR_MS);
		await expect(cache.wrap('k', MINUTE_MS, fetcher, options)).rejects.toBe(denied);

		vi.advanceTimersByTime(DAY_MS);
		await expect(cache.wrap('k', MINUTE_MS, fetcher, options)).rejects.toBe(offline);

		// It also guards the fresh copy a refresh skipped.
		const skipped = sequence<string>('a', denied);
		await cache.wrap('s', HOUR_MS, skipped, { persist: false });
		await expect(
			cache.wrap('s', HOUR_MS, skipped, { ...options, persist: false, refresh: true }),
		).rejects.toBe(denied);
	});

	it('resolveCache keeps the given cache, creates one, or only dedupes', async () => {
		const given = createMemoryCache();
		expect(resolveCache(given)).toBe(given);

		const own = resolveCache();
		expect(own).not.toBe(resolveCache());
		const stored = sequence('a', 'b');
		await own.wrap('k', HOUR_MS, stored);
		expect(await own.wrap('k', HOUR_MS, stored)).toBe('a');

		const off = resolveCache(false);
		const gate = deferred<string>();
		const fetcher = vi.fn(() => gate.promise);
		const reads = [off.wrap('k', HOUR_MS, fetcher), off.wrap('k', HOUR_MS, fetcher)];
		gate.resolve('a');
		expect(await Promise.all(reads)).toEqual(['a', 'a']);
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(await off.peek('k')).toBeNull();
		const failure = new Error('offline');
		await expect(off.wrap('k', HOUR_MS, sequence<string>(failure))).rejects.toBe(failure);
	});

	it('invalid options throw ConfigError', () => {
		expect(() => createMemoryCache({ maxEntries: -1 })).toThrow(ConfigError);
		expect(() => createMemoryCache({ maxEntries: 1.5 })).toThrow(ConfigError);
		expect(() => createMemoryCache({ maxStaleMs: -1 })).toThrow(ConfigError);
		expect(() => createMemoryCache({ maxStaleMs: Number.NaN })).toThrow(
			'`maxStaleMs` must be a non-negative number, got NaN.',
		);
		expect(() => createMemoryCache({ maxEntrys: 5 } as never)).toThrow(
			'unknown option `maxEntrys`; the options are maxEntries, maxBytes, maxStaleMs.',
		);
		for (const options of [null, 5, 'small', []]) {
			expect(() => createMemoryCache(options as never), JSON.stringify(options)).toThrow(ConfigError);
		}
	});

	it('keeps 500 entries by default and evicts the least recently used one beyond', async () => {
		const cache = createMemoryCache();
		for (let index = 0; index <= 500; index++) await cache.wrap(`k${index}`, HOUR_MS, sequence(index));
		expect(await cache.peek('k0')).toBeNull();
		expect((await cache.peek('k1'))?.value).toBe(1);
		expect((await cache.peek('k500'))?.value).toBe(500);
	});

	it('the default maxStaleMs leaves a 7-day TTL a real stale window', async () => {
		const cache = createMemoryCache();
		const failure = new Error('offline');
		const fetcher = sequence<string>('a', failure);
		await cache.wrap('k', 7 * DAY_MS, fetcher);
		vi.advanceTimersByTime(7 * DAY_MS + HOUR_MS);
		expect(await cache.wrap('k', 7 * DAY_MS, fetcher)).toBe('a');
		vi.advanceTimersByTime(21 * DAY_MS);
		expect(await cache.wrap('k', 7 * DAY_MS, fetcher)).toBe('a');
		vi.advanceTimersByTime(2 * DAY_MS);
		await expect(cache.wrap('k', 7 * DAY_MS, fetcher)).rejects.toBe(failure);
	});

	it('a failed refresh is never answered with a still-fresh null', async () => {
		const cache = createMemoryCache();
		const failure = new Error('HTTP 500');
		const fetcher = sequence<string | null>(null, failure);
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBeNull();
		await expect(cache.wrap('k', HOUR_MS, fetcher, { refresh: true })).rejects.toBe(failure);
		// Outside the kept layer as well, where the skipped copy is the only one.
		const unkept = sequence<string | null>(null, failure);
		await cache.wrap('u', HOUR_MS, unkept, { persist: false });
		await expect(cache.wrap('u', HOUR_MS, unkept, { persist: false, refresh: true })).rejects.toBe(
			failure,
		);
		// The remembered miss itself is untouched: a plain read still gets it without a fetch.
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBeNull();
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it('staleIfError sees the value: a stored miss never answers a failure, on any read', async () => {
		const cache = createMemoryCache();
		const failure = new Error('HTTP 503');
		const isMiss = (value: string[]) => value.length === 0;
		const options = {
			staleIfError: (_error: unknown, _ageMs: number, value: string[]) => !isMiss(value),
		};
		const fetcher = sequence<string[]>([], failure);
		expect(await cache.wrap('k', HOUR_MS, fetcher, options)).toEqual([]);
		vi.advanceTimersByTime(2 * HOUR_MS);
		// Every read of the outage fails: no hold is written for a copy that was declined.
		await expect(cache.wrap('k', HOUR_MS, fetcher, options)).rejects.toBe(failure);
		await expect(cache.wrap('k', HOUR_MS, fetcher, options)).rejects.toBe(failure);
		vi.advanceTimersByTime(MINUTE_MS);
		await expect(cache.wrap('k', HOUR_MS, fetcher, options)).rejects.toBe(failure);
		expect(fetcher).toHaveBeenCalledTimes(4);
		// On the refresh path too, where the miss is still fresh.
		const refreshed = sequence<string[]>([], failure);
		await cache.wrap('r', HOUR_MS, refreshed, options);
		await expect(cache.wrap('r', HOUR_MS, refreshed, { ...options, refresh: true })).rejects.toBe(
			failure,
		);

		// A stored hit under the same predicate does answer.
		const hit = sequence<string[]>(['a'], failure);
		await cache.wrap('hit', HOUR_MS, hit, options);
		vi.advanceTimersByTime(2 * HOUR_MS);
		expect(await cache.wrap('hit', HOUR_MS, hit, options)).toEqual(['a']);
	});

	it('a held copy is checked against the predicate of every read', async () => {
		const cache = createMemoryCache();
		const failure = new Error('HTTP 503');
		const fetcher = sequence<string[]>([], failure);
		await cache.wrap('k', HOUR_MS, fetcher);
		vi.advanceTimersByTime(2 * HOUR_MS);
		// A reader without a miss test accepts the stale empty list, which starts the hold.
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toEqual([]);
		expect(fetcher).toHaveBeenCalledTimes(2);
		// A reader that names it a miss is not answered from the hold: its fetch runs and fails.
		const seen: unknown[] = [];
		const strict = {
			staleIfError: (error: unknown, _ageMs: number, value: string[]) => {
				seen.push(error);
				return value.length > 0;
			},
		};
		await expect(cache.wrap('k', HOUR_MS, fetcher, strict)).rejects.toBe(failure);
		expect(fetcher).toHaveBeenCalledTimes(3);
		// The hold was judged with the error it answered.
		expect(seen[0]).toBe(failure);
		// The lenient reader is still served from it.
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toEqual([]);
		expect(fetcher).toHaveBeenCalledTimes(3);
		// So is nobody who keeps the key out of the kept layer.
		await expect(cache.wrap('k', HOUR_MS, fetcher, { persist: false })).rejects.toBe(failure);
	});

	it('the hold does not outlive a staleIfError age bound', async () => {
		const cache = createMemoryCache();
		const failure = new Error('HTTP 503');
		const ages: number[] = [];
		const options = {
			staleIfError: (_error: unknown, ageMs: number) => {
				ages.push(ageMs);
				return ageMs <= 2 * HOUR_MS;
			},
		};
		const fetcher = sequence<string>('a', failure);
		await cache.wrap('k', HOUR_MS, fetcher, options);
		vi.advanceTimersByTime(2 * HOUR_MS - MINUTE_MS);
		expect(await cache.wrap('k', HOUR_MS, fetcher, options)).toBe('a');
		// Inside the bound the hold answers without a fetch.
		vi.advanceTimersByTime(MINUTE_MS);
		expect(await cache.wrap('k', HOUR_MS, fetcher, options)).toBe('a');
		expect(fetcher).toHaveBeenCalledTimes(2);
		// One millisecond past it, with four minutes of the hold left, the failure surfaces.
		vi.advanceTimersByTime(1);
		await expect(cache.wrap('k', HOUR_MS, fetcher, options)).rejects.toBe(failure);
		expect(fetcher).toHaveBeenCalledTimes(3);
		expect(ages).toEqual([2 * HOUR_MS - MINUTE_MS, 2 * HOUR_MS, 2 * HOUR_MS + 1, 2 * HOUR_MS + 1]);
	});

	it('the hold does not outlive maxStaleMs', async () => {
		const cache = createMemoryCache({ maxStaleMs: DAY_MS });
		const failure = new Error('offline');
		const fetcher = sequence<string>('a', failure);
		await cache.wrap('k', HOUR_MS, fetcher);
		vi.advanceTimersByTime(DAY_MS - MINUTE_MS);
		expect(await cache.wrap('k', HOUR_MS, fetcher)).toBe('a');
		vi.advanceTimersByTime(MINUTE_MS + 1);
		await expect(cache.wrap('k', HOUR_MS, fetcher)).rejects.toBe(failure);
	});

	it('a failed refresh leaves a healthy fresh entry its TTL and its value', async () => {
		const cache = createMemoryCache();
		const fetcher = sequence<string>('a', new Error('offline'), 'b');
		await cache.wrap('k', DAY_MS, fetcher);
		expect(await cache.wrap('k', DAY_MS, fetcher, { refresh: true })).toBe('a');
		vi.advanceTimersByTime(HOUR_MS);
		expect(await cache.wrap('k', DAY_MS, fetcher)).toBe('a');
		expect(fetcher).toHaveBeenCalledTimes(2);

		// A current value that is not kept is not pushed aside by the older kept copy.
		const options = { shouldPersist: (value: string[]) => value.length > 0 };
		const lists = sequence<string[]>(['old'], [], new Error('offline'));
		await cache.wrap('l', HOUR_MS, lists, options);
		vi.advanceTimersByTime(HOUR_MS);
		expect(await cache.wrap('l', HOUR_MS, lists, options)).toEqual([]);
		expect(await cache.wrap('l', HOUR_MS, lists, { ...options, refresh: true })).toEqual(['old']);
		expect(await cache.wrap('l', HOUR_MS, lists, options)).toEqual([]);
	});

	it('a refresh during the hold is answered by the kept copy, never by the hold as a fresh value', async () => {
		const cache = createMemoryCache();
		const denied = new Error('HTTP 401');
		const offline = new Error('offline');
		const options = { staleIfError: (error: unknown) => error !== denied };
		const fetcher = sequence<string>('a', offline, denied);
		await cache.wrap('k', HOUR_MS, fetcher, options);
		vi.advanceTimersByTime(2 * HOUR_MS);
		expect(await cache.wrap('k', HOUR_MS, fetcher, options)).toBe('a');
		await expect(cache.wrap('k', HOUR_MS, fetcher, { ...options, refresh: true })).rejects.toBe(denied);
	});

	it('a staleIfError that throws lets the fetch error surface', async () => {
		const cache = createMemoryCache();
		const failure = new Error('offline');
		const options = {
			staleIfError: (): boolean => {
				throw new Error('predicate bug');
			},
		};
		const fetcher = sequence<string>('a', failure);
		await cache.wrap('k', HOUR_MS, fetcher, options);
		vi.advanceTimersByTime(HOUR_MS);
		await expect(cache.wrap('k', HOUR_MS, fetcher, options)).rejects.toBe(failure);
	});

	it('neverStale refuses every copy', async () => {
		const cache = createMemoryCache();
		const failure = new Error('offline');
		const fetcher = sequence<string>('a', failure);
		await cache.wrap('k', HOUR_MS, fetcher, { staleIfError: neverStale });
		await expect(
			cache.wrap('k', HOUR_MS, fetcher, { staleIfError: neverStale, refresh: true }),
		).rejects.toBe(failure);
	});

	it('peek returns a value wrap still serves, whatever maxStaleMs', async () => {
		const cache = createMemoryCache({ maxStaleMs: HOUR_MS });
		await cache.wrap('k', DAY_MS, sequence('a'));
		vi.advanceTimersByTime(2 * HOUR_MS);
		expect(await cache.wrap('k', DAY_MS, sequence('never'))).toBe('a');
		expect(await cache.peek('k')).toEqual({ value: 'a', ageMs: 2 * HOUR_MS });
		vi.advanceTimersByTime(DAY_MS);
		expect(await cache.peek('k')).toBeNull();
	});

	describe("a failure shared by joined callers is put to each caller's own rule", () => {
		it('a refresh joined to a plain read is not answered from the copy the plain read allowed', async () => {
			const cache = createMemoryCache();
			await cache.wrap('k', HOUR_MS, async () => 'old');
			vi.advanceTimersByTime(HOUR_MS);
			const failure = new Error('down');
			const gate = deferred<string>();
			const plain = cache.wrap('k', HOUR_MS, () => gate.promise);
			const refresh = cache.wrap('k', HOUR_MS, async () => 'unused', {
				refresh: true,
				staleIfError: neverStale,
			});
			gate.reject(failure);
			expect(await plain).toBe('old');
			await expect(refresh).rejects.toBe(failure);
		});

		it('a plain read joined to a refresh is answered from the copy its own rule allows', async () => {
			const cache = createMemoryCache();
			await cache.wrap('k', HOUR_MS, async () => 'old');
			vi.advanceTimersByTime(HOUR_MS);
			const failure = new Error('down');
			const gate = deferred<string>();
			const refresh = cache.wrap('k', HOUR_MS, () => gate.promise, {
				refresh: true,
				staleIfError: neverStale,
			});
			const askedPlain = vi.fn(() => true);
			const plain = cache.wrap('k', HOUR_MS, async () => 'unused', { staleIfError: askedPlain });
			gate.reject(failure);
			await expect(refresh).rejects.toBe(failure);
			expect(await plain).toBe('old');
			expect(askedPlain).toHaveBeenCalledWith(failure, HOUR_MS, 'old');
		});

		it('every joined caller gets the one fetched value', async () => {
			const cache = createMemoryCache();
			const gate = deferred<{ n: number }>();
			const fetcher = vi.fn(() => gate.promise);
			const callers = [
				cache.wrap('k', HOUR_MS, fetcher),
				cache.wrap('k', HOUR_MS, fetcher, { refresh: true }),
				cache.wrap('k', HOUR_MS, fetcher, { staleIfError: neverStale }),
			];
			const value = { n: 1 };
			gate.resolve(value);
			for (const answer of await Promise.all(callers)) expect(answer).toBe(value);
			expect(fetcher).toHaveBeenCalledTimes(1);
		});
	});

	describe('options that throw', () => {
		it('a ttlFor that throws answers the fetched value and stores nothing', async () => {
			const cache = createMemoryCache();
			const options = {
				ttlFor: (): number => {
					throw new Error('ttlFor broke');
				},
			};
			expect(await cache.wrap('k', HOUR_MS, async () => 'a', options)).toBe('a');
			expect(await cache.peek('k')).toBeNull();
		});

		it('a shouldPersist that throws stores the value for its TTL but keeps it out of the kept layer', async () => {
			const cache = createMemoryCache();
			const options = {
				shouldPersist: (): boolean => {
					throw new Error('shouldPersist broke');
				},
			};
			await cache.wrap('k', HOUR_MS, async () => 'old');
			vi.advanceTimersByTime(HOUR_MS);
			expect(await cache.wrap('k', HOUR_MS, async () => 'new', options)).toBe('new');
			expect(await cache.wrap('k', HOUR_MS, async () => 'unused')).toBe('new');
			vi.advanceTimersByTime(HOUR_MS);
			// The failure is answered from the kept copy, which the throwing predicate did not replace.
			expect(await cache.wrap('k', HOUR_MS, () => Promise.reject(new Error('down')))).toBe('old');
		});
	});

	it('refuses option values of the wrong type, null included, instead of taking the default', () => {
		for (const options of [
			{ maxStaleMs: '5' },
			{ maxStaleMs: null },
			{ maxEntries: null },
			{ maxEntries: '5' },
		]) {
			expect(() => createMemoryCache(options as never), JSON.stringify(options)).toThrow(ConfigError);
		}
		expect(() => createMemoryCache({ maxStaleMs: Infinity })).not.toThrow();
	});

	it('resolveCache refuses anything that is no cache, naming the provider when given', () => {
		for (const cache of [
			true,
			null,
			{},
			[],
			'memory',
			{ wrap: () => undefined, peek: () => undefined },
		]) {
			let error: unknown;
			try {
				resolveCache(cache as never, 'example');
			} catch (caught) {
				error = caught;
			}
			expect(error, JSON.stringify(cache)).toBeInstanceOf(ConfigError);
			expect((error as ConfigError).provider).toBe('example');
			expect((error as ConfigError).message).toMatch(/^example: `cache` must be a cache/);
		}
		expect(() => resolveCache({} as never)).toThrow(/^`cache` must be a cache/);
		const custom = { wrap: async () => undefined, peek: async () => null, clear: () => undefined };
		expect(resolveCache(custom as never, 'example')).toBe(custom);
	});
});

describe('memory cache bounds (size and age)', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	/** A value whose JSON text is `chars` long. */
	function sized(chars: number): string {
		return 'x'.repeat(chars - 2);
	}

	it('the default byte bound is 16 MiB', () => {
		expect(DEFAULT_MEMORY_CACHE_MAX_BYTES).toBe(16 * 1024 * 1024);
	});

	it('evicts the least recently used entries once the values weigh more than maxBytes', async () => {
		const cache = createMemoryCache({ maxBytes: 30 });
		await cache.wrap('a', DAY_MS, async () => sized(10));
		await cache.wrap('b', DAY_MS, async () => sized(10));
		await cache.wrap('c', DAY_MS, async () => sized(10));
		// A hit is a use: `a` is now the most recent.
		await cache.wrap('a', DAY_MS, async () => 'refetched');
		await cache.wrap('d', DAY_MS, async () => sized(10));
		expect(await cache.peek('b')).toBeNull();
		expect((await cache.peek('a'))?.value).toBe(sized(10));
		expect(await cache.peek('c')).not.toBeNull();
		expect(await cache.peek('d')).not.toBeNull();
	});

	it('a value larger than maxBytes, or one without JSON text, is answered but not stored, and drops the older copy', async () => {
		const cache = createMemoryCache({ maxBytes: 30 });
		await cache.wrap('k', DAY_MS, async () => sized(10));
		await cache.wrap('small', DAY_MS, async () => sized(10));
		expect(await cache.wrap('k', DAY_MS, async () => sized(31), { refresh: true })).toBe(sized(31));
		expect(await cache.peek('k')).toBeNull();
		// Nothing else was evicted to make room for it.
		expect(await cache.peek('small')).not.toBeNull();
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		await expect(cache.wrap('cyclic', DAY_MS, async () => cyclic)).resolves.toBe(cyclic);
		expect(await cache.peek('cyclic')).toBeNull();
		expect(await cache.wrap('big', DAY_MS, async () => 10n as never)).toBe(10n);
		expect(await cache.peek('big')).toBeNull();
	});

	it('drops entries past their stale horizon, so they never crowd out live ones', async () => {
		const cache = createMemoryCache({ maxBytes: 30, maxStaleMs: HOUR_MS });
		await cache.wrap('live1', DAY_MS, async () => sized(10));
		await cache.wrap('live2', DAY_MS, async () => sized(10));
		await cache.wrap('dead', MINUTE_MS, async () => sized(10));
		vi.advanceTimersByTime(2 * HOUR_MS);
		await cache.wrap('live3', DAY_MS, async () => sized(10));
		// Without the sweep the full cache would have evicted `live1`, the least recently used.
		expect(await cache.peek('live1')).not.toBeNull();
		expect(await cache.peek('live3')).not.toBeNull();
		expect(await cache.peek('dead')).toBeNull();
	});

	it('refuses a byte bound that is not a non-negative integer', () => {
		for (const maxBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '10', null]) {
			expect(() => createMemoryCache({ maxBytes: maxBytes as never })).toThrow(ConfigError);
		}
		expect(() => createMemoryCache({ maxBytes: 0 })).not.toThrow();
	});

	it('resolveCache creates the default cache with the module defaults', async () => {
		const cache = resolveCache(undefined, 'example', { maxStaleMs: HOUR_MS });
		await cache.wrap('k', MINUTE_MS, async () => 'v');
		vi.advanceTimersByTime(MINUTE_MS + HOUR_MS + 1);
		// Past the module's horizon: not even `peek` answers it.
		expect(await cache.peek('k')).toBeNull();
		expect(() => resolveCache(undefined, 'example', { maxBytes: -1 })).toThrow(ConfigError);
	});
});

/** `createPersistentCache` as `docs/core.md` prints it, over an in-memory string store. */
async function documentedAdapter(): Promise<Cache & { sweep(): Promise<number> }> {
	const page = readFileSync(new URL('../../docs/core.md', import.meta.url), 'utf8');
	const block = [...page.matchAll(/```ts\n([\s\S]*?)```/g)].find((match) =>
		match[1]?.includes('export function createPersistentCache('),
	);
	const { outputText } = ts.transpileModule(block?.[1] ?? '', {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
	});
	const adapter = (await import(`data:text/javascript,${encodeURIComponent(outputText)}`)) as {
		createPersistentCache(store: object): Cache & { sweep(): Promise<number> };
	};
	const stored = new Map<string, string>();
	return adapter.createPersistentCache({
		getItem: async (key: string) => stored.get(key) ?? null,
		setItem: async (key: string, value: string) => void stored.set(key, value),
		removeItem: async (key: string) => void stored.delete(key),
		getAllKeys: async () => [...stored.keys()],
	});
}

describe.each([
	['the memory cache', async (): Promise<Cache> => createMemoryCache()],
	['the persistent cache of docs/core.md', documentedAdapter],
])('joined callers of %s', (_name, create) => {
	const failure = new Error('down');
	const down = async (): Promise<string> => Promise.reject(failure);
	const refreshOnly = { refresh: true, staleIfError: neverStale };

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('a failure is put to the failure rule of each caller, whoever came first', async () => {
		const cache = await create();
		await cache.wrap('k', HOUR_MS, async () => 'old');
		vi.advanceTimersByTime(HOUR_MS);
		const asked = vi.fn(() => true);
		for (const order of ['read first', 'refresh first']) {
			const read = () => cache.wrap('k', 1, down, { staleIfError: asked });
			const refresh = () => cache.wrap('k', 1, down, refreshOnly);
			const calls = order === 'read first' ? [read(), refresh()] : [refresh(), read()];
			const settled = await Promise.allSettled(calls);
			const answers = order === 'read first' ? settled : settled.reverse();
			expect(answers).toEqual([
				{ status: 'fulfilled', value: 'old' },
				{ status: 'rejected', reason: failure },
			]);
			expect(asked).toHaveBeenLastCalledWith(failure, expect.any(Number), 'old');
			vi.advanceTimersByTime(1);
		}
	});

	it('a refresh made together with a read that the store answers still reaches the network', async () => {
		const cache = await create();
		await cache.wrap('k', HOUR_MS, async () => 'old');
		const fetcher = vi.fn(async () => 'new');
		const answers = await Promise.all([
			cache.wrap('k', HOUR_MS, fetcher),
			cache.wrap('k', HOUR_MS, fetcher, refreshOnly),
			cache.wrap('k', HOUR_MS, fetcher, refreshOnly),
		]);
		expect(answers).toEqual(['old', 'new', 'new']);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it('a read inside the TTL does not fail with the refresh it joined, whatever its failure rule', async () => {
		const cache = await create();
		await cache.wrap('k', HOUR_MS, async () => 'old');
		const refresh = cache.wrap('k', HOUR_MS, down, refreshOnly);
		const read = cache.wrap('k', HOUR_MS, down, { staleIfError: neverStale });
		expect(await Promise.allSettled([refresh, read])).toEqual([
			{ status: 'rejected', reason: failure },
			{ status: 'fulfilled', value: 'old' },
		]);
	});
});

describe('the persistent cache of docs/core.md', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('sweep drops an entry kept out of the store at its expiry, and a stored one past its stale window', async () => {
		const cache = await documentedAdapter();
		await cache.wrap('typed', HOUR_MS, async () => 'a', { persist: false });
		await cache.wrap('kept', HOUR_MS, async () => 'b');
		vi.advanceTimersByTime(HOUR_MS - 1);
		expect(await cache.sweep()).toBe(0);
		expect(await cache.peek('typed')).toMatchObject({ value: 'a' });
		vi.advanceTimersByTime(1);
		expect(await cache.sweep()).toBe(0);
		expect(await cache.peek('typed')).toBeNull();
		expect(await cache.peek('kept')).toMatchObject({ value: 'b' });
		vi.advanceTimersByTime(30 * DAY_MS);
		expect(await cache.sweep()).toBe(1);
		expect(await cache.peek('kept')).toBeNull();
	});
});
