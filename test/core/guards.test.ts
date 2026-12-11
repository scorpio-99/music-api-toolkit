import { describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	HttpError,
	MusicApiError,
	NetworkError,
	ParseError,
	RateLimitError,
	StalledError,
	TimeoutError,
	isConfigError,
	isHttpError,
	isMusicApiError,
	isNetworkError,
	isParseError,
	isRateLimitError,
	isStalledError,
	isTimeoutError,
} from '../../src/core/index';
import type * as ErrorsModule from '../../src/core/errors';
import { brandError, hasErrorBrand } from '../../src/core/internal';
import { WikimediaApiError, isWikimediaApiError } from '../../src/wikimedia/index';

const URL = 'https://api.example.org/v1/things';

/** A second copy of the error module, as a process that loads the ESM and the CommonJS build
 *  has: its classes are other objects than the first copy's. */
async function secondCopy(): Promise<typeof ErrorsModule> {
	vi.resetModules();
	return import('../../src/core/errors');
}

describe('error guards', () => {
	it('answer for the class and every subclass, and for nothing else', () => {
		const errors = {
			base: new MusicApiError('m'),
			config: new ConfigError('m'),
			http: new HttpError('m', { status: 500, url: URL }),
			rate: new RateLimitError('m', { status: 429, url: URL }),
			timeout: new TimeoutError('m', { timeoutMs: 10 }),
			network: new NetworkError('m'),
			parse: new ParseError('m', { url: URL }),
			stalled: new StalledError('m', { retryAfterMs: 10 }),
		};
		const guards: [(value: unknown) => boolean, (keyof typeof errors)[]][] = [
			[isMusicApiError, Object.keys(errors) as (keyof typeof errors)[]],
			[isConfigError, ['config']],
			[isHttpError, ['http', 'rate']],
			[isRateLimitError, ['rate']],
			[isTimeoutError, ['timeout']],
			[isNetworkError, ['network']],
			[isParseError, ['parse']],
			[isStalledError, ['stalled']],
		];
		for (const [guard, holds] of guards) {
			for (const [name, error] of Object.entries(errors)) {
				expect(guard(error), `${guard.name}(${name})`).toBe(
					holds.includes(name as keyof typeof errors),
				);
			}
			for (const other of [new Error('m'), new TypeError('m'), null, undefined, 'HttpError', {}]) {
				expect(guard(other)).toBe(false);
			}
		}
	});

	it('hold for an error of another copy of the package, where instanceof does not', async () => {
		const other = await secondCopy();
		const rate = new other.RateLimitError('m', { status: 429, url: URL });
		expect(rate).not.toBeInstanceOf(RateLimitError);
		expect(rate).not.toBeInstanceOf(HttpError);
		expect(isRateLimitError(rate)).toBe(true);
		expect(isHttpError(rate, 429)).toBe(true);
		expect(isMusicApiError(rate)).toBe(true);
		expect(isTimeoutError(rate)).toBe(false);
		expect(isTimeoutError(new other.TimeoutError('m', { timeoutMs: 5 }))).toBe(true);
	});

	it('isHttpError narrows to one status when given one', () => {
		const error = new HttpError('m', { status: 404, url: URL });
		expect(isHttpError(error, 404)).toBe(true);
		expect(isHttpError(error, 500)).toBe(false);
		expect(isHttpError(new RateLimitError('m', { status: 429, url: URL }), 429)).toBe(true);
	});

	it('the brand is not enumerable: a spread, JSON and Object.keys do not carry it', () => {
		const error = new HttpError('m', { status: 500, url: URL });
		expect(Object.keys(error)).not.toContain(Symbol.for('music-api-toolkit.error-kinds'));
		expect(Object.getOwnPropertySymbols({ ...error })).toEqual([]);
		expect(JSON.stringify(error)).not.toContain('MusicApiError');
		expect(isHttpError({ ...error })).toBe(false);
	});

	it('a subclass declared elsewhere keeps the guards of its parents and adds its own', () => {
		class ExampleError extends HttpError {
			constructor(message: string) {
				super(message, { status: 418, url: URL });
				this.name = 'ExampleError';
				brandError(this, 'ExampleError');
			}
		}
		const error = new ExampleError('m');
		expect(isHttpError(error, 418)).toBe(true);
		expect(hasErrorBrand(error, 'ExampleError')).toBe(true);
		expect(hasErrorBrand(new HttpError('m', { status: 418, url: URL }), 'ExampleError')).toBe(false);
	});

	it('a value whose brand getter throws is no error of the package', () => {
		const hostile = Object.defineProperty({}, Symbol.for('music-api-toolkit.error-kinds'), {
			get() {
				throw new Error('no');
			},
		});
		expect(isMusicApiError(hostile)).toBe(false);
	});

	it('a provider error has its own guard, optionally by code', () => {
		const error = new WikimediaApiError('m', { code: 'no-such-entity', host: 'www.wikidata.org' });
		expect(isWikimediaApiError(error)).toBe(true);
		expect(isWikimediaApiError(error, 'no-such-entity')).toBe(true);
		expect(isWikimediaApiError(error, 'other')).toBe(false);
		expect(isMusicApiError(error)).toBe(true);
		expect(isHttpError(error)).toBe(false);
		expect(isWikimediaApiError(new MusicApiError('m'))).toBe(false);
	});
});
