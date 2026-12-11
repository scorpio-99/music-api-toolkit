import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	HttpError,
	NetworkError,
	ParseError,
	RateLimitError,
	TimeoutError,
	requestJson,
	toHttpError,
	type FetchLike,
} from '../../src/core/internal';
import { fakeResponse, heldFetch } from './helpers';

const SECRET_URL = 'https://api.example.org/v2/events.json?apikey=secret&keyword=x';

describe('request', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('returns ok, status, headers and parsed data', async () => {
		const fetch: FetchLike = async () =>
			fakeResponse({ status: 200, body: { id: 'a1', tags: ['x'] }, headers: { 'X-Remaining': '42' } });
		const response = await requestJson(fetch, { provider: 'demo', url: 'https://api.example.org/a' });
		expect(response.ok).toBe(true);
		expect(response.status).toBe(200);
		expect(response.headers.get('x-remaining')).toBe('42');
		expect(response.data).toEqual({ id: 'a1', tags: ['x'] });
	});

	it('sends the given headers and a signal', async () => {
		const fetch = vi.fn<FetchLike>(async () => fakeResponse({ body: {} }));
		const headers = { Authorization: 'Bearer token', Accept: 'application/json' };
		await requestJson(fetch, { provider: 'demo', url: 'https://api.example.org/a', headers });
		const [url, init] = fetch.mock.calls[0] ?? [];
		expect(url).toBe('https://api.example.org/a');
		expect(init?.headers).toEqual(headers);
		expect(init?.signal).toBeDefined();
		expect(init?.signal?.aborted).toBe(false);

		// No header of its own: without `headers` none is sent.
		await requestJson(fetch, { provider: 'demo', url: 'https://api.example.org/a' });
		expect(fetch.mock.calls[1]?.[1]?.headers).toBeUndefined();
	});

	it('a non-ok status does not throw; data is the parsed error body', async () => {
		const fetch: FetchLike = async () =>
			fakeResponse({
				status: 404,
				body: { errors: [{ code: '40403' }] },
				headers: { 'Retry-After': '1' },
			});
		const response = await requestJson(fetch, { provider: 'demo', url: 'https://api.example.org/a' });
		expect(response.ok).toBe(false);
		expect(response.status).toBe(404);
		expect(response.data).toEqual({ errors: [{ code: '40403' }] });
		expect(response.headers.get('retry-after')).toBe('1');
	});

	it('a non-ok status with a non-JSON body gives data undefined', async () => {
		const html: FetchLike = async () => fakeResponse({ status: 502, text: '<html>Bad gateway</html>' });
		const response = await requestJson(html, { provider: 'demo', url: 'https://api.example.org/a' });
		expect(response.status).toBe(502);
		expect(response.data).toBeUndefined();

		// Not even a body read that fails replaces the status.
		const broken: FetchLike = async () => ({
			...fakeResponse({ status: 500 }),
			text: async () => Promise.reject(new Error('connection reset')),
		});
		const second = await requestJson(broken, { provider: 'demo', url: 'https://api.example.org/a' });
		expect(second.status).toBe(500);
		expect(second.data).toBeUndefined();
	});

	it('an ok status with invalid JSON throws ParseError', async () => {
		const fetch: FetchLike = async () => fakeResponse({ status: 200, text: '<html>maintenance</html>' });
		const error: unknown = await requestJson(fetch, { provider: 'demo', url: SECRET_URL }).catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(ParseError);
		expect((error as ParseError).provider).toBe('demo');
		expect((error as ParseError).url).toBe('https://api.example.org/v2/events.json');
		expect((error as ParseError).message).not.toContain('secret');
	});

	it('a rejected fetch throws NetworkError with the cause and the provider', async () => {
		const cause = new TypeError('Network request failed');
		const fetch: FetchLike = async () => Promise.reject(cause);
		const error: unknown = await requestJson(fetch, { provider: 'demo', url: SECRET_URL }).catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(NetworkError);
		// A summary of what fetch threw, not the object itself (see `NetworkError`).
		expect((error as NetworkError).cause).not.toBe(cause);
		expect(((error as NetworkError).cause as Error).name).toBe('TypeError');
		expect(((error as NetworkError).cause as Error).message).toBe('Network request failed');
		expect((error as NetworkError).provider).toBe('demo');
		expect((error as NetworkError).message).not.toContain('secret');

		// A connection that drops while the body arrives is a network failure, not a parse error.
		const dropped: FetchLike = async () => ({
			...fakeResponse({ status: 200 }),
			text: async () => Promise.reject(cause),
		});
		await expect(requestJson(dropped, { provider: 'demo', url: SECRET_URL })).rejects.toBeInstanceOf(
			NetworkError,
		);
	});

	it('a stalled fetch throws TimeoutError after timeoutMs', async () => {
		vi.useFakeTimers();
		const held = heldFetch();
		const result = requestJson(held.fetch, { provider: 'demo', url: SECRET_URL, timeoutMs: 3000 });
		const outcome = result.catch((e: unknown) => e);
		await vi.advanceTimersByTimeAsync(2999);
		expect(held.calls[0]?.init?.signal?.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		const error = await outcome;
		expect(error).toBeInstanceOf(TimeoutError);
		expect((error as TimeoutError).timeoutMs).toBe(3000);
		expect((error as TimeoutError).provider).toBe('demo');
		expect(held.calls[0]?.init?.signal?.aborted).toBe(true);
		expect(vi.getTimerCount()).toBe(0);

		// Without `timeoutMs` the default budget applies.
		const byDefault = requestJson(held.fetch, { provider: 'demo', url: SECRET_URL }).catch(
			(e: unknown) => e,
		);
		await vi.advanceTimersByTimeAsync(14_999);
		expect(held.calls[1]?.init?.signal?.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(((await byDefault) as TimeoutError).timeoutMs).toBe(15_000);
	});

	it('a stalled BODY read throws TimeoutError', async () => {
		vi.useFakeTimers();
		for (const status of [200, 503]) {
			const fetch: FetchLike = async () => ({
				...fakeResponse({ status }),
				json: () => new Promise<never>(() => {}),
				text: () => new Promise<never>(() => {}),
			});
			const result = requestJson(fetch, { provider: 'demo', url: SECRET_URL, timeoutMs: 1000 });
			const outcome = expect(result).rejects.toBeInstanceOf(TimeoutError);
			await vi.advanceTimersByTimeAsync(1000);
			await outcome;
		}
	});

	it('toHttpError builds RateLimitError on 429 with retryAfterMs from the header', () => {
		const response = { status: 429, headers: fakeResponse({ headers: { 'Retry-After': '7' } }).headers };
		const error = toHttpError({ provider: 'demo', url: SECRET_URL }, response);
		expect(error).toBeInstanceOf(RateLimitError);
		expect(error.name).toBe('RateLimitError');
		expect(error.status).toBe(429);
		expect(error.retryAfterMs).toBe(7000);
		expect(error.provider).toBe('demo');
	});

	it('toHttpError keeps the status error when the headers object throws or answers no string', () => {
		const leaky = {
			get(): string | null {
				throw new Error(`header read failed for ${SECRET_URL}`);
			},
		};
		const error = toHttpError({ provider: 'demo', url: SECRET_URL }, { status: 429, headers: leaky });
		expect(error).toBeInstanceOf(RateLimitError);
		expect(error.retryAfterMs).toBeUndefined();
		const odd = { get: () => 7 as unknown as string };
		expect(
			toHttpError({ provider: 'demo', url: SECRET_URL }, { status: 503, headers: odd }).retryAfterMs,
		).toBeUndefined();
	});

	it('toHttpError builds HttpError otherwise, with the given code', () => {
		const response = { status: 404, headers: fakeResponse().headers };
		const error = toHttpError({ provider: 'demo', url: SECRET_URL }, response, '40403');
		expect(error).toBeInstanceOf(HttpError);
		expect(error).not.toBeInstanceOf(RateLimitError);
		expect(error.status).toBe(404);
		expect(error.code).toBe('40403');
		expect(error.retryAfterMs).toBeUndefined();
		expect(error.message).toContain('404');
		expect(error.message).toContain('40403');
		expect(toHttpError({ provider: 'demo', url: SECRET_URL }, response).code).toBeUndefined();
		// Only a 429 is a RateLimitError; a 5xx keeps its Retry-After on a plain HttpError.
		for (const status of [430, 500, 503]) {
			const answer = { status, headers: fakeResponse({ headers: { 'Retry-After': '3' } }).headers };
			const server = toHttpError({ provider: 'demo', url: SECRET_URL }, answer);
			expect(server, String(status)).toBeInstanceOf(HttpError);
			expect(server, String(status)).not.toBeInstanceOf(RateLimitError);
			expect(server.name).toBe('HttpError');
			expect(server.retryAfterMs).toBe(3000);
		}
	});

	it('error url and message carry no query string', async () => {
		const response = await requestJson(async () => fakeResponse({ status: 500 }), {
			provider: 'demo',
			url: SECRET_URL,
		});
		const error = toHttpError({ provider: 'demo', url: SECRET_URL }, response);
		expect(error.url).toBe('https://api.example.org/v2/events.json');
		for (const text of [error.url, error.message, String(error), JSON.stringify(error)]) {
			expect(text).not.toContain('secret');
			expect(text).not.toContain('apikey');
		}
	});

	it('a fetch that puts the full URL into its rejection leaks nothing through NetworkError', async () => {
		const inner = new Error(`getaddrinfo ENOTFOUND api.example.org (${SECRET_URL})`);
		const thrown = Object.assign(new Error(`request to ${SECRET_URL} failed, reason: ENOTFOUND`), {
			name: 'FetchError',
			input: SECRET_URL,
			cause: inner,
		});
		const fetch: FetchLike = async () => Promise.reject(thrown);
		const error: unknown = await requestJson(fetch, { provider: 'demo', url: SECRET_URL }).catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(NetworkError);
		const cause = (error as NetworkError).cause as Error;
		expect(cause.name).toBe('FetchError');
		const texts = [
			String(error),
			JSON.stringify(error),
			cause.message,
			JSON.stringify(Object.entries(cause)),
		];
		texts.push((cause.cause as Error).message);
		for (const text of texts) {
			expect(text).not.toContain('secret');
			expect(text).not.toContain('apikey');
		}

		// The same for a body read that fails.
		const dropped: FetchLike = async () => ({
			...fakeResponse({ status: 200 }),
			text: async () => Promise.reject(thrown),
		});
		const late: unknown = await requestJson(dropped, { provider: 'demo', url: SECRET_URL }).catch(
			(e: unknown) => e,
		);
		expect(late).toBeInstanceOf(NetworkError);
		expect(((late as NetworkError).cause as Error).message).not.toContain('secret');
	});
});
