import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	HttpError,
	createMemoryCache,
	resolveStaleOnError,
	staleOnErrorCovers,
	wrapWithStaleOnError,
	type StaleAnswerEvent,
	type StaleOnErrorWrapOptions,
} from '../../src/core/internal';

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2030-01-01T00:00:00Z');

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('resolveStaleOnError', () => {
	it('takes the three modes and the fallback for a value left out', () => {
		expect(resolveStaleOnError(undefined, 'reads', 'example')).toBe('reads');
		for (const mode of ['never', 'reads', 'reads-and-refresh'] as const) {
			expect(resolveStaleOnError(mode, 'never', 'example')).toBe(mode);
		}
	});

	it.each(['always', '', true, false, null, 1, {}])(
		'refuses %j with a ConfigError naming the provider',
		(value) => {
			expect(() => resolveStaleOnError(value, 'never', 'example')).toThrow(ConfigError);
			expect(() => resolveStaleOnError(value, 'never', 'example')).toThrow(
				/^example: `staleOnError` must be 'never', 'reads' or 'reads-and-refresh', got /,
			);
		},
	);
});

describe('resolveStaleOnError with values JSON cannot show', () => {
	it('refuses a bigint, a circular object and a symbol with the ConfigError, not a TypeError', () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		for (const value of [10n, circular, Symbol('mode')]) {
			expect(() => resolveStaleOnError(value, 'never', 'example')).toThrow(ConfigError);
		}
		expect(() => resolveStaleOnError(10n, 'never', 'example')).toThrow(/got bigint\.$/);
	});
});

describe('staleOnErrorCovers', () => {
	it('is the table of the three modes', () => {
		expect(staleOnErrorCovers('never', false)).toBe(false);
		expect(staleOnErrorCovers('never', true)).toBe(false);
		expect(staleOnErrorCovers('reads', false)).toBe(true);
		expect(staleOnErrorCovers('reads', true)).toBe(false);
		expect(staleOnErrorCovers('reads-and-refresh', false)).toBe(true);
		expect(staleOnErrorCovers('reads-and-refresh', true)).toBe(true);
	});
});

describe('wrapWithStaleOnError', () => {
	const failure = new Error('down');
	const down = (): Promise<never> => Promise.reject(failure);

	/** A cache holding `value` under `k`, stored at NOW with a one-hour lifetime. */
	async function seeded<T>(value: T) {
		const cache = createMemoryCache({ maxStaleMs: 365 * 24 * HOUR });
		await cache.wrap('k', HOUR, async () => value);
		const events: StaleAnswerEvent[] = [];
		function read(
			fetcher: () => Promise<T>,
			options: Partial<StaleOnErrorWrapOptions<T>> & Pick<StaleOnErrorWrapOptions<T>, 'staleOnError'>,
		): Promise<T> {
			return wrapWithStaleOnError(cache, 'k', HOUR, fetcher, {
				maxStaleMs: 24 * HOUR,
				provider: 'test',
				kind: 'thing',
				onStale: (event) => events.push(event),
				...options,
			});
		}
		return { read, events };
	}

	it("'never' rejects with the fetcher's error, with and without refresh", async () => {
		const { read, events } = await seeded(['x']);
		vi.setSystemTime(NOW + 2 * HOUR);
		await expect(read(down, { staleOnError: 'never' })).rejects.toBe(failure);
		await expect(read(down, { staleOnError: 'never', refresh: true })).rejects.toBe(failure);
		expect(events).toEqual([]);
	});

	it('judges each joined caller by its own mode and reports each copy answer to its own caller', async () => {
		const { read, events } = await seeded(['x']);
		vi.setSystemTime(NOW + 2 * HOUR);
		let fail!: (error: unknown) => void;
		const held = new Promise<string[]>((_resolve, reject) => {
			fail = reject;
		});
		const otherEvents: StaleAnswerEvent[] = [];
		const plain = read(() => held, { staleOnError: 'reads' });
		const refresh = read(down, { staleOnError: 'reads', refresh: true });
		const second = read(down, { staleOnError: 'reads', onStale: (event) => otherEvents.push(event) });
		fail(failure);
		await expect(plain).resolves.toEqual(['x']);
		// The refresh joined the plain read's request; under 'reads' its failure surfaces.
		await expect(refresh).rejects.toBe(failure);
		await expect(second).resolves.toEqual(['x']);
		expect(events).toEqual([
			{ provider: 'test', kind: 'thing', key: 'k', ageMs: 2 * HOUR, error: failure },
		]);
		expect(otherEvents).toEqual([
			{ provider: 'test', kind: 'thing', key: 'k', ageMs: 2 * HOUR, error: failure },
		]);
	});

	it('a plain read that joins a failing refresh is still answered from the copy', async () => {
		const { read, events } = await seeded(['x']);
		vi.setSystemTime(NOW + 2 * HOUR);
		let fail!: (error: unknown) => void;
		const held = new Promise<string[]>((_resolve, reject) => {
			fail = reject;
		});
		const refresh = read(() => held, { staleOnError: 'reads', refresh: true });
		const plain = read(down, { staleOnError: 'reads' });
		fail(failure);
		await expect(refresh).rejects.toBe(failure);
		await expect(plain).resolves.toEqual(['x']);
		expect(events).toHaveLength(1);
	});

	it("'reads' answers a plain read from the copy and reports it; a refresh rejects", async () => {
		const { read, events } = await seeded(['x']);
		vi.setSystemTime(NOW + 2 * HOUR);
		await expect(read(down, { staleOnError: 'reads' })).resolves.toEqual(['x']);
		expect(events).toEqual([
			{ provider: 'test', kind: 'thing', key: 'k', ageMs: 2 * HOUR, error: failure },
		]);
		await expect(read(down, { staleOnError: 'reads', refresh: true })).rejects.toBe(failure);
		expect(events).toHaveLength(1);
	});

	it("'reads-and-refresh' answers a failed refresh, of a copy inside its lifetime as well", async () => {
		const { read, events } = await seeded(['x']);
		await expect(read(down, { staleOnError: 'reads-and-refresh', refresh: true })).resolves.toEqual([
			'x',
		]);
		vi.setSystemTime(NOW + 2 * HOUR);
		await expect(read(down, { staleOnError: 'reads-and-refresh', refresh: true })).resolves.toEqual([
			'x',
		]);
		expect(events.map((event) => event.ageMs)).toEqual([0, 2 * HOUR]);
	});

	it('reports every later read the held copy answers, and nothing for a fetched or fresh answer', async () => {
		const { read, events } = await seeded(['x']);
		await read(async () => ['never called'], { staleOnError: 'reads' });
		vi.setSystemTime(NOW + 2 * HOUR);
		await read(down, { staleOnError: 'reads' });
		// Inside the cache's hold: no fetch, the same copy, one more report.
		const fetcher = vi.fn(down);
		await expect(read(fetcher, { staleOnError: 'reads' })).resolves.toEqual(['x']);
		expect(fetcher).not.toHaveBeenCalled();
		expect(events).toHaveLength(2);
		vi.setSystemTime(NOW + 3 * HOUR);
		await expect(read(async () => ['y'], { staleOnError: 'reads' })).resolves.toEqual(['y']);
		expect(events).toHaveLength(2);
	});

	it('refuses a copy older than maxStaleMs, a maxStaleMs of 0, and a miss', async () => {
		const { read, events } = await seeded<string[]>([]);
		vi.setSystemTime(NOW + 2 * HOUR);
		const isMiss = (value: string[]): boolean => value.length === 0;
		await expect(read(down, { staleOnError: 'reads', isMiss })).rejects.toBe(failure);

		vi.setSystemTime(NOW);
		const full = await seeded(['x']);
		vi.setSystemTime(NOW + 2 * HOUR);
		await expect(full.read(down, { staleOnError: 'reads', maxStaleMs: 0 })).rejects.toBe(failure);
		await expect(full.read(down, { staleOnError: 'reads', maxStaleMs: HOUR })).rejects.toBe(failure);
		await expect(full.read(down, { staleOnError: 'reads', maxStaleMs: 2 * HOUR })).resolves.toEqual([
			'x',
		]);
		expect(events).toEqual([]);
		expect(full.events).toHaveLength(1);
	});

	it('never answers a 401 or 403 of a credentialed provider; without the flag the status is a failure like any other', async () => {
		for (const status of [401, 403]) {
			const refusal = new HttpError('refused', {
				provider: 'example',
				status,
				url: 'https://example.org',
			});
			const { read } = await seeded(['x']);
			vi.setSystemTime(NOW + 2 * HOUR);
			const refused = (): Promise<never> => Promise.reject(refusal);
			await expect(read(refused, { staleOnError: 'reads', credentialed: true })).rejects.toBe(refusal);
			await expect(read(refused, { staleOnError: 'reads' })).resolves.toEqual(['x']);
			vi.setSystemTime(NOW);
		}
	});

	it('never answers an invalid call argument or a failure `refuses` names', async () => {
		const { read } = await seeded(['x']);
		vi.setSystemTime(NOW + 2 * HOUR);
		for (const mistake of [new TypeError('bad'), new RangeError('bad')]) {
			await expect(read(() => Promise.reject(mistake), { staleOnError: 'reads' })).rejects.toBe(
				mistake,
			);
		}
		await expect(
			read(down, { staleOnError: 'reads', refuses: (error) => error === failure }),
		).rejects.toBe(failure);
	});

	it('an onStale that throws or rejects does not fail the read or leave a rejection behind', async () => {
		for (const onStale of [
			() => {
				throw new Error('observer');
			},
			() => Promise.reject(new Error('observer')),
			() => ({
				then: (_: unknown, rejected: (error: unknown) => void) => rejected(new Error('observer')),
			}),
		]) {
			const { read } = await seeded(['x']);
			vi.setSystemTime(NOW + 2 * HOUR);
			await expect(read(down, { staleOnError: 'reads', onStale })).resolves.toEqual(['x']);
			vi.setSystemTime(NOW);
		}
	});

	it('passes the other wrap options through', async () => {
		const cache = createMemoryCache();
		const options = { staleOnError: 'reads', maxStaleMs: HOUR, provider: 'test', kind: 'thing' } as const;
		await wrapWithStaleOnError(cache, 'short', HOUR, async () => 'v', { ...options, ttlFor: () => 1000 });
		vi.setSystemTime(NOW + 1001);
		const fetcher = vi.fn(async () => 'w');
		await expect(wrapWithStaleOnError(cache, 'short', HOUR, fetcher, options)).resolves.toBe('w');
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
});
