import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	HttpError,
	NetworkError,
	ParseError,
	RateLimitError,
	TimeoutError,
	redactText,
	redactUrl,
	requestJson,
	resolveFetch,
	toHttpError,
	ConfigError,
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

	it('redactUrl keeps origin and path, survives an unparsable input', () => {
		expect(redactUrl('https://api.example.org/v2/events.json?apikey=secret#top')).toBe(
			'https://api.example.org/v2/events.json',
		);
		expect(redactUrl('https://api.example.org:8443/a/b')).toBe('https://api.example.org:8443/a/b');
		expect(redactUrl('https://api.example.org/a#token=secret')).toBe('https://api.example.org/a');
		expect(redactUrl('https://user:secret@api.example.org/a?x=1')).toBe('https://api.example.org/a');
		expect(redactUrl('not a url?apikey=secret')).toBe('not a url');
		expect(redactUrl('')).toBe('');
	});

	it('redactUrl reads a URL the way fetch does', () => {
		// The userinfo ends at the LAST `@` of the authority.
		expect(redactUrl('https://user:p@SECRET@host.example/x')).toBe('https://host.example/x');
		// Leading whitespace and control characters, and tabs or line breaks anywhere, are ignored.
		expect(redactUrl(' https://user:SECRET@host.example/x')).toBe('https://host.example/x');
		expect(redactUrl('\u0001\thttps://user:SECRET@host.example/x \n')).toBe('https://host.example/x');
		expect(redactUrl('ht\ntps://user:SEC\tRET@host.example/x')).toBe('https://host.example/x');
		// No scheme, any number of slashes, backslashes for slashes.
		expect(redactUrl('//user:SECRET@host.example/x')).toBe('//host.example/x');
		expect(redactUrl('https:/user:SECRET@host.example/x')).toBe('https:/host.example/x');
		expect(redactUrl('https:user:SECRET@host.example/x')).toBe('https:host.example/x');
		expect(redactUrl('https:\\\\user:SECRET@host.example\\x?k=SECRET')).toBe('https://host.example/x');
		expect(redactUrl('HTTPS://user:SECRET@host.example/x?APIKEY=SECRET')).toBe('HTTPS://host.example/x');
		// An `@` in the path is not userinfo.
		expect(redactUrl('https://host.example/users/@me')).toBe('https://host.example/users/@me');
		expect(redactUrl('https://host.example:8443/a@b/c')).toBe('https://host.example:8443/a@b/c');
	});

	it('redactText takes URLs, bare query strings and the known secrets out of running text', () => {
		const url = 'https://host.example/v2/events.json?apikey=SECRETKEY123&size=20#frag-part';
		expect(redactText(`request to ${url} failed, reason: getaddrinfo ENOTFOUND host.example`)).toBe(
			'request to https://host.example/v2/events.json failed, reason: getaddrinfo ENOTFOUND host.example',
		);
		expect(redactText('Invalid URL: /v2/events.json?apikey=SECRETKEY123')).toBe(
			'Invalid URL: /v2/events.json',
		);
		expect(redactText('"https://user:SECRET@host.example/x" refused')).toBe(
			'"https://host.example/x" refused',
		);
		expect(redactText('key SECRETKEY123 rejected, size 20', url)).toBe(
			'key [redacted] rejected, size 20',
		);
		expect(redactText('connect ECONNREFUSED 127.0.0.1:443')).toBe('connect ECONNREFUSED 127.0.0.1:443');
		expect(redactText('')).toBe('');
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

	it('resolveFetch prefers the injected fetch and needs one of the two', async () => {
		const injected: FetchLike = async () => fakeResponse();
		expect(resolveFetch(injected)).toBe(injected);

		const platform = vi.fn(async () => fakeResponse({ body: 'platform' }));
		vi.stubGlobal('fetch', platform);
		const resolved = resolveFetch();
		await resolved('https://api.example.org/a', { headers: { A: 'b' } });
		expect(platform).toHaveBeenCalledWith('https://api.example.org/a', { headers: { A: 'b' } });

		vi.stubGlobal('fetch', undefined);
		expect(() => resolveFetch()).toThrow(ConfigError);
	});

	it('resolveFetch names the provider it is given in both of its refusals', () => {
		for (const run of [
			() => resolveFetch(5 as unknown as FetchLike, 'demo'),
			() => {
				vi.stubGlobal('fetch', undefined);
				return resolveFetch(undefined, 'demo');
			},
		]) {
			let error: unknown;
			try {
				run();
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(ConfigError);
			expect((error as ConfigError).provider).toBe('demo');
			expect((error as ConfigError).message).toMatch(/^demo: /);
		}
	});
});
