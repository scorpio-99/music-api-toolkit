import { describe, expect, it } from 'vitest';
import {
	ConfigError,
	HttpError,
	MusicApiError,
	NetworkError,
	ParseError,
	RateLimitError,
	TimeoutError,
} from '../../src/core/index';

describe('errors', () => {
	it('subclasses keep their chain', () => {
		const http = { status: 500, url: 'https://api.example.org/v1/things' };
		const cases: [MusicApiError, string, (abstract new (...args: never[]) => Error)[]][] = [
			[new MusicApiError('m'), 'MusicApiError', [MusicApiError]],
			[new ConfigError('m'), 'ConfigError', [ConfigError, MusicApiError]],
			[new TimeoutError('m', { timeoutMs: 10 }), 'TimeoutError', [TimeoutError, MusicApiError]],
			[new NetworkError('m'), 'NetworkError', [NetworkError, MusicApiError]],
			[new HttpError('m', http), 'HttpError', [HttpError, MusicApiError]],
			[new RateLimitError('m', http), 'RateLimitError', [RateLimitError, HttpError, MusicApiError]],
			[new ParseError('m', { url: http.url }), 'ParseError', [ParseError, MusicApiError]],
		];
		for (const [error, name, chain] of cases) {
			expect(error.name).toBe(name);
			expect(error.message).toBe('m');
			expect(error).toBeInstanceOf(Error);
			for (const parent of chain) expect(error).toBeInstanceOf(parent);
		}
		expect(new HttpError('m', http)).not.toBeInstanceOf(RateLimitError);
		expect(new ConfigError('m')).not.toBeInstanceOf(HttpError);
	});

	it('RateLimitError is an HttpError', () => {
		const error = new RateLimitError('slow down', {
			provider: 'ticketmaster',
			status: 429,
			url: 'https://api.example.org/v2/events',
			retryAfterMs: 2000,
			code: 'quota',
		});
		expect(error).toBeInstanceOf(HttpError);
		expect(error.status).toBe(429);
		expect(error.url).toBe('https://api.example.org/v2/events');
		expect(error.retryAfterMs).toBe(2000);
		expect(error.provider).toBe('ticketmaster');
		expect(error.code).toBe('quota');
	});

	it('cause is preserved', () => {
		const original = new TypeError('socket hang up');
		const error = new NetworkError('request failed', { provider: 'wikidata', cause: original });
		expect(error.cause).toBe(original);
		expect(error.provider).toBe('wikidata');
		expect(new NetworkError('request failed').cause).toBeUndefined();
	});

	it('an error stores its url redacted, whatever it is given', () => {
		const url = 'https://user:secret@api.example.org/v2/events?apikey=secret#frag';
		expect(new HttpError('m', { status: 500, url }).url).toBe('https://api.example.org/v2/events');
		expect(new ParseError('m', { url }).url).toBe('https://api.example.org/v2/events');
	});

	it('a subclass declared elsewhere keeps the chain', () => {
		class QuotaError extends RateLimitError {
			readonly resetAt = 5;
		}
		const error = new QuotaError('m', { status: 429, url: 'https://api.example.org/x' });
		expect(error).toBeInstanceOf(QuotaError);
		expect(error).toBeInstanceOf(RateLimitError);
		expect(error.resetAt).toBe(5);
	});
});
