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
		const error = new MusicApiError('request failed', { provider: 'wikidata', cause: original });
		expect(error.cause).toBe(original);
		expect(error.provider).toBe('wikidata');
		expect(new MusicApiError('request failed').cause).toBeUndefined();
	});

	it('NetworkError keeps a summary of its cause: name, message and code, never the object', () => {
		const original = Object.assign(new TypeError('socket hang up'), { code: 'ECONNRESET' });
		const error = new NetworkError('request failed', { provider: 'wikidata', cause: original });
		const cause = error.cause as Error & { code?: string };
		expect(cause).not.toBe(original);
		expect(cause).toBeInstanceOf(Error);
		expect(cause.name).toBe('TypeError');
		expect(cause.message).toBe('socket hang up');
		expect(cause.code).toBe('ECONNRESET');
		expect(error.provider).toBe('wikidata');
		expect(new NetworkError('request failed').cause).toBeUndefined();
		expect(new NetworkError('request failed', { cause: 'offline' }).cause).toBe('offline');
		expect(new NetworkError('request failed', { cause: 7 }).cause).toBe(7);
	});

	it('NetworkError never exposes a URL with secrets, however deep the cause carries it', () => {
		const url =
			'https://app.example.org/discovery/v2/events.json?apikey=SECRETKEY123&keyword=two%20words&size=20';
		// The shapes fetch implementations throw: the URL in the message, in a nested cause and
		// in fields of the error object.
		const root = Object.assign(new Error(`getaddrinfo ENOTFOUND, url ${url}`), { code: 'ENOTFOUND' });
		const middle = Object.assign(new Error(`request to ${url} failed, reason: socket hang up`), {
			name: 'FetchError',
			input: url,
			url,
			cause: root,
		});
		const original = new TypeError('fetch failed for /discovery/v2/events.json?apikey=SECRETKEY123', {
			cause: middle,
		});
		const error = new NetworkError(`demo: request to ${url} failed`, {
			provider: 'demo',
			url,
			cause: original,
		});

		const seen: string[] = [error.message, String(error), JSON.stringify(error)];
		let depth = 0;
		for (let link: unknown = error.cause; link instanceof Error; link = link.cause) {
			depth++;
			seen.push(link.name, link.message, JSON.stringify(link), JSON.stringify(Object.entries(link)));
			expect(Object.keys(link)).not.toContain('input');
			expect(Object.keys(link)).not.toContain('url');
		}
		expect(depth).toBe(3);
		for (const text of seen) {
			expect(text).not.toContain('SECRETKEY123');
			expect(text).not.toContain('apikey');
		}
		expect((error.cause as Error).name).toBe('TypeError');
		expect(((error.cause as Error).cause as Error).name).toBe('FetchError');
		expect(((error.cause as Error).cause as Error).message).toBe(
			'request to https://app.example.org/discovery/v2/events.json failed, reason: socket hang up',
		);
		expect((((error.cause as Error).cause as Error).cause as Error & { code: string }).code).toBe(
			'ENOTFOUND',
		);

		// A key that appears outside any URL is recognised through the `url` option, in its
		// percent-decoded form as well.
		const bare = new NetworkError('failed', {
			url,
			cause: new Error('bad key SECRETKEY123 for "two words"'),
		});
		expect((bare.cause as Error).message).toBe('bad key [redacted] for "[redacted]"');

		// A cause whose getters throw, or that points at itself, does not break construction.
		const hostile = {
			get message(): string {
				throw new Error('no');
			},
			name: 'Odd',
		} as { cause?: unknown };
		hostile.cause = hostile;
		expect((new NetworkError('failed', { cause: hostile }).cause as Error).name).toBe('Odd');
	});

	it('a summarised cause keeps the cause and four levels of its own causes, no deeper', () => {
		let chain: Error | undefined;
		for (let level = 7; level >= 1; level--) chain = new Error(`level ${level}`, { cause: chain });
		const kept: string[] = [];
		for (
			let link: unknown = new NetworkError('failed', { cause: chain }).cause;
			link instanceof Error;
			link = link.cause
		) {
			kept.push(link.message);
		}
		expect(kept).toEqual(['level 1', 'level 2', 'level 3', 'level 4', 'level 5']);
	});

	it('a function as cause is dropped; a number or boolean is kept as it is', () => {
		expect(new NetworkError('failed', { cause: () => 'SECRETKEY123' }).cause).toBeUndefined();
		expect(new NetworkError('failed', { cause: 42 }).cause).toBe(42);
		expect(new NetworkError('failed', { cause: false }).cause).toBe(false);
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
