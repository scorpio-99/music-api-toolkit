import { describe, expect, it } from 'vitest';
import {
	ConfigError,
	HttpError,
	assertKnownFields,
	base64Encode,
	base64UrlEncode,
	callSafely,
	chunksOf,
	configFailure,
	createRateLimiter,
	createSemaphore,
	createThrottle,
	errorMessage,
	isUuid,
	nonNegativeInteger,
	nonNegativeNumber,
	optionalObject,
	orDefault,
	positiveInteger,
	positiveNumber,
	priorityRank,
	queryString,
	queueBound,
	staleCopyMayAnswer,
	uniqueSorted,
	utf8Bytes,
} from '../../src/core/internal';
import { expectNoUnhandledRejection, platformTurns } from './helpers';

function messageOf(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		return (error as Error).message;
	}
	return '';
}

describe('configuration validators', () => {
	const fail = configFailure('example');

	it('throw a ConfigError that carries the provider and prefixes the message', () => {
		let error: unknown;
		try {
			fail('bad');
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(ConfigError);
		expect(error).toMatchObject({ provider: 'example', message: 'example: bad' });
		expect(messageOf(() => configFailure()('bare'))).toBe('bare');
	});

	it('name the unknown option and the known ones', () => {
		expect(messageOf(() => assertKnownFields(fail, 'ttl.', { readsMs: 1, reads: 2 }, ['readsMs']))).toBe(
			'example: unknown option `ttl.reads`; the options are readsMs.',
		);
		expect(optionalObject(fail, 'ttl', undefined, ['readsMs'])).toBeUndefined();
		expect(messageOf(() => optionalObject(fail, 'ttl', [] as never, ['readsMs']))).toBe(
			'example: `ttl` must be an object, got an array.',
		);
		expect(messageOf(() => optionalObject(fail, 'ttl', null, ['readsMs']))).toBe(
			'example: `ttl` must be an object, got null.',
		);
	});

	it('take the default only for a value left out, never for null', () => {
		expect(orDefault(fail, 'x', undefined, 5)).toBe(5);
		expect(orDefault(fail, 'x', 0, 5)).toBe(0);
		expect(messageOf(() => orDefault(fail, 'x', null, 5))).toBe(
			'example: `x` must not be null; leave it out for the default.',
		);
	});

	it('check the ranges their names promise', () => {
		expect(positiveNumber(fail, 'x', 0.5)).toBe(0.5);
		expect(nonNegativeNumber(fail, 'x', 0)).toBe(0);
		expect(positiveInteger(fail, 'x', 3)).toBe(3);
		expect(nonNegativeInteger(fail, 'x', 0)).toBe(0);
		expect(queueBound(fail, 'x', false)).toBe(false);
		expect(queueBound(fail, 'x', Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
		for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1', null]) {
			expect(() => positiveNumber(fail, 'x', value)).toThrow(ConfigError);
		}
		for (const value of [-1, Number.NaN, '0'])
			expect(() => nonNegativeNumber(fail, 'x', value)).toThrow();
		for (const value of [0, 1.5, '2']) expect(() => positiveInteger(fail, 'x', value)).toThrow();
		for (const value of [-1, 0.5]) expect(() => nonNegativeInteger(fail, 'x', value)).toThrow();
		for (const value of [0, -1, Number.NaN, true]) expect(() => queueBound(fail, 'x', value)).toThrow();
		expect(messageOf(() => positiveNumber(fail, 'timeoutMs', '5'))).toBe(
			'example: `timeoutMs` must be a positive number, got string.',
		);
	});
});

describe('callSafely', () => {
	it('drops what a callback throws and what its promise rejects with, or hands it on', async () => {
		const seen: unknown[] = [];
		const thrown = new Error('thrown');
		const rejected = new Error('rejected');
		callSafely(() => {
			throw thrown;
		});
		callSafely(
			() => {
				throw thrown;
			},
			(error) => seen.push(error),
		);
		callSafely(
			async () => Promise.reject(rejected),
			(error) => seen.push(error),
		);
		callSafely(async () => Promise.reject(rejected));
		// A thenable of another library that rejects through its callback.
		const foreign = new Error('foreign');
		callSafely(
			() => ({ then: (_resolved: unknown, failed: (error: unknown) => void) => failed(foreign) }),
			(error) => seen.push(error),
		);
		await platformTurns();
		expect(seen).toEqual([thrown, foreign, rejected]);
	});

	it('a failing report goes nowhere', async () => {
		await expectNoUnhandledRejection(() => {
			callSafely(
				() => {
					throw new Error('first');
				},
				() => {
					throw new Error('second');
				},
			);
			callSafely(
				async () => Promise.reject(new Error('first')),
				async () => Promise.reject(new Error('second')),
			);
		});
	});
});

describe('small helpers', () => {
	it('priorityRank ranks the three priorities and refuses anything else', () => {
		expect([
			priorityRank('high'),
			priorityRank(undefined),
			priorityRank('normal'),
			priorityRank('low'),
		]).toEqual([0, 1, 1, 2]);
		for (const value of ['urgent', null, 0])
			expect(() => priorityRank(value, 'example')).toThrow(TypeError);
		expect(messageOf(() => priorityRank('urgent', 'example'))).toBe(
			'example: `priority` must be "high", "normal" or "low".',
		);
	});

	it('isUuid takes the 8-4-4-4-12 hex form in either case', () => {
		expect(isUuid('5b11f4ce-a62d-471e-81fc-a69a8278c7da')).toBe(true);
		expect(isUuid('5B11F4CE-A62D-471E-81FC-A69A8278C7DA')).toBe(true);
		for (const value of [
			'5b11f4ce-a62d-471e-81fc-a69a8278c7d',
			'5b11f4cea62d471e81fca69a8278c7da',
			7,
			null,
		]) {
			expect(isUuid(value)).toBe(false);
		}
	});

	it('chunksOf and uniqueSorted', () => {
		expect(chunksOf([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
		expect(chunksOf([], 3)).toEqual([]);
		expect(uniqueSorted(['b', 'a', 'b', 'C'])).toEqual(['C', 'a', 'b']);
	});

	it('queryString encodes names and values', () => {
		expect(queryString({ a: '1 2', 'b&c': 'ä=' })).toBe('a=1%202&b%26c=%C3%A4%3D');
	});

	it('errorMessage reads any thrown value', () => {
		expect(errorMessage(new Error('boom'))).toBe('boom');
		expect(errorMessage('text')).toBe('text');
		expect(errorMessage(Object.create(null))).toBe('object');
	});

	it('base64 in both alphabets, without padding', () => {
		expect(base64Encode(utf8Bytes('ab?>'))).toBe('YWI/Pg');
		expect(base64UrlEncode(utf8Bytes('ab?>'))).toBe('YWI_Pg');
		expect(base64Encode(utf8Bytes('€'))).toBe('4oKs');
		expect(base64Encode([])).toBe('');
	});
});

describe('staleCopyMayAnswer', () => {
	const rule = { staleOnError: 'reads', refresh: false, maxStaleMs: 1_000 } as const;
	const down = new Error('down');

	it('lets a copy inside the bound answer a failure the mode covers', () => {
		expect(staleCopyMayAnswer(down, 1_000, rule)).toBe(true);
		expect(staleCopyMayAnswer(down, 1_001, rule)).toBe(false);
		expect(staleCopyMayAnswer(down, 1, { ...rule, refresh: true })).toBe(false);
		expect(staleCopyMayAnswer(down, 1, { ...rule, staleOnError: 'never' })).toBe(false);
		expect(staleCopyMayAnswer(down, 0, { ...rule, maxStaleMs: 0 })).toBe(false);
	});

	it('never answers a refused credential or an invalid call argument', () => {
		const refused = new HttpError('m', { status: 401, url: 'https://api.example.org/' });
		expect(staleCopyMayAnswer(refused, 1, { ...rule, credentialed: true })).toBe(false);
		expect(staleCopyMayAnswer(refused, 1, rule)).toBe(true);
		expect(staleCopyMayAnswer(new TypeError('m'), 1, rule)).toBe(false);
		expect(staleCopyMayAnswer(new RangeError('m'), 1, rule)).toBe(false);
	});
});

describe('core creators refuse an option they do not read', () => {
	it('createSemaphore, createRateLimiter and createThrottle', () => {
		expect(messageOf(() => createSemaphore(1, { aging: 5 } as never))).toBe(
			'unknown option `aging`; the options are agingMs.',
		);
		expect(() => createSemaphore(1, [] as never)).toThrow(ConfigError);
		expect(messageOf(() => createRateLimiter({ minSpacingMs: 100 } as never))).toBe(
			'unknown option `minSpacingMs`; the options are maxPerWindow, windowMs, minIntervalMs, marginMs, agingMs.',
		);
		expect(() => createRateLimiter(null as never)).toThrow(ConfigError);
		expect(
			messageOf(() =>
				createThrottle({ maxPause: 1 } as never, { provider: 'example', field: 'throttle' }),
			),
		).toBe(
			'example: unknown option `throttle.maxPause`; the options are baseDelayMs, maxDelayMs, maxPauseMs, maxWaitMs.',
		);
		expect(
			messageOf(() => createThrottle({ maxPauseMs: 0 }, { provider: 'example', field: 'throttle' })),
		).toBe('example: `throttle.maxPauseMs` must be a positive number, got 0.');
	});
});

describe('createQueueDeadline options', () => {
	it('refuses an option it does not read', async () => {
		const { createQueueDeadline } = await import('../../src/core/index');
		expect(() => createQueueDeadline(1_000, { subjekt: 'lookup' } as never)).toThrow(
			'unknown option `subjekt`; the options are provider, subject.',
		);
		expect(() => createQueueDeadline(1_000, { provider: 'example', subject: 'lookup' })).not.toThrow();
	});
});
