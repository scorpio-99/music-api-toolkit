import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	HttpError,
	NetworkError,
	ParseError,
	RateLimitError,
	type FetchResponseLike,
} from '../../src/core/index';
import { WikimediaApiError, createWikimediaClient } from '../../src/wikimedia/index';
import { deferred, fakeResponse, heldFetch } from '../core/helpers';
import { ACTION_URL, REST_URL, TEST_USER_AGENT, recordingFetch, rejectionOf, settle } from './helpers';

async function tick(ms = 0): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

function clientWith(answer: Parameters<typeof recordingFetch>[0]) {
	const recorded = recordingFetch(answer);
	const client = createWikimediaClient({
		userAgent: TEST_USER_AGENT,
		fetch: recorded.fetch,
		limits: { minIntervalMs: 0, requestsPerSecond: 1_000 },
	});
	return { client, calls: recorded.calls };
}

describe('statuses', () => {
	it('resolves the parsed body, and `null` for a 404', async () => {
		const { client } = clientWith((url) =>
			url.endsWith('Missing') ? { status: 404 } : { body: { title: 'Example' } },
		);
		expect(await client.getJson(REST_URL)).toEqual({ title: 'Example' });
		expect(await client.getJson('https://en.wikipedia.org/api/rest_v1/page/summary/Missing')).toBeNull();
	});

	it.each([403, 408, 429, 500, 503])(
		'rejects for %i with a typed error naming the host',
		async (status) => {
			const { client } = clientWith(() => ({ status }));
			const error = await rejectionOf(client.getJson(REST_URL));
			expect(error).toBeInstanceOf(HttpError);
			expect(error).toMatchObject({ status, provider: 'wikimedia' });
			expect((error as HttpError).message).toContain('en.wikipedia.org');
			// 503 is a throttle answer like 429: it pauses the gate and carries the same class.
			expect(error instanceof RateLimitError).toBe(status === 429 || status === 503);
		},
	);

	it('rejects for a 400 instead of reading it as a miss', async () => {
		const { client } = clientWith(() => ({ status: 400 }));
		expect(await rejectionOf(client.getJson(REST_URL))).toMatchObject({ name: 'HttpError', status: 400 });
	});

	it('rejects for invalid JSON and for a failed request', async () => {
		const broken = clientWith(() => ({ text: '<html>' }));
		expect(await rejectionOf(broken.client.getJson(REST_URL))).toBeInstanceOf(ParseError);

		const offline = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: () => Promise.reject(new Error('offline')),
		});
		const error = await rejectionOf(offline.getJson(REST_URL));
		expect(error).toBeInstanceOf(NetworkError);
		expect((error as NetworkError).message).toContain('en.wikipedia.org');
	});

	it('sends one attempt only', async () => {
		const { client, calls } = clientWith(() => ({ status: 500 }));
		await rejectionOf(client.getJson(REST_URL));
		await tick(60_000);
		expect(calls).toHaveLength(1);
	});
});

describe('action', () => {
	it('adds format=json and origin=* and encodes the parameters', async () => {
		const { client, calls } = clientWith(() => ({ body: { batchcomplete: '' } }));
		const data = await client.action('www.wikidata.org', {
			action: 'query',
			gsrsearch: 'haswbstatement:P2850=1000000001',
			ids: 'Q9000001|Q9000002',
			format: 'xml',
		});
		expect(data).toEqual({ batchcomplete: '' });
		const url = calls[0]?.url ?? '';
		expect(url.startsWith('https://www.wikidata.org/w/api.php?')).toBe(true);
		const params = new URL(url).searchParams;
		expect(params.get('format')).toBe('json');
		expect(params.get('origin')).toBe('*');
		expect(params.get('ids')).toBe('Q9000001|Q9000002');
		expect(url).toContain('gsrsearch=haswbstatement%3AP2850%3D1000000001');
	});

	it('rejects with a rate-limit error for `ratelimited` and `maxlag`, and pauses the gate', async () => {
		for (const code of ['ratelimited', 'maxlag']) {
			const { client, calls } = clientWith((_url, index) =>
				index === 0 ? { body: { error: { code } } } : { body: {} },
			);
			const error = await rejectionOf(client.action('www.wikidata.org', { action: 'query' }));
			expect(error).toBeInstanceOf(RateLimitError);
			expect(error).toMatchObject({ code });

			const next = settle(client.getJson(REST_URL));
			await tick(4_999);
			expect(calls).toHaveLength(1);
			await tick(1);
			expect((await next).ok).toBe(true);
		}
	});

	it('rejects with the code of any other error body, without a pause', async () => {
		const { client, calls } = clientWith((_url, index) =>
			index === 0 ? { body: { error: { code: 'cirrussearch-too-busy-error' } } } : { body: {} },
		);
		const error = await rejectionOf(client.action('www.wikidata.org', { action: 'query' }));
		expect(error).toBeInstanceOf(WikimediaApiError);
		expect(error).toMatchObject({ code: 'cirrussearch-too-busy-error', host: 'www.wikidata.org' });

		await client.action('www.wikidata.org', { action: 'query' });
		expect(calls).toHaveLength(2);
	});

	it('reads an error body on the Action path through getJson as well', async () => {
		const { client } = clientWith(() => ({ body: { error: { code: 'badvalue' } } }));
		expect(await rejectionOf(client.getJson(ACTION_URL))).toBeInstanceOf(WikimediaApiError);
	});

	it('rejects for a 404 and for a host outside Wikimedia', async () => {
		const { client, calls } = clientWith(() => ({ status: 404 }));
		expect(await rejectionOf(client.action('en.wikipedia.org', { action: 'query' }))).toMatchObject({
			name: 'HttpError',
			status: 404,
		});
		expect(await rejectionOf(client.action('example.org', { action: 'query' }))).toBeInstanceOf(
			TypeError,
		);
		expect(await rejectionOf(client.action('en.wikipedia.org/w/api.php?x=', {}))).toBeInstanceOf(
			TypeError,
		);
		expect(calls).toHaveLength(1);
	});
});

describe('headers', () => {
	it('sends the configured User-Agent under both names on every request, and nothing conditional', async () => {
		const { client, calls } = clientWith(() => ({ body: {} }));
		await client.getJson(REST_URL);
		await client.action('www.wikidata.org', { action: 'query' });
		expect(calls).toHaveLength(2);
		for (const call of calls) {
			expect(call.init?.headers).toEqual({
				'User-Agent': TEST_USER_AGENT,
				'Api-User-Agent': TEST_USER_AGENT,
				Accept: 'application/json',
			});
			const names = Object.keys(call.init?.headers ?? {}).map((name) => name.toLowerCase());
			expect(names).not.toContain('if-none-match');
			expect(names).not.toContain('if-modified-since');
		}
	});

	it('builds the User-Agent from parts', async () => {
		const recorded = recordingFetch();
		const client = createWikimediaClient({
			userAgent: { name: 'example-app', version: '2.3.0', contact: 'dev@example.org' },
			fetch: recorded.fetch,
		});
		await client.getJson(REST_URL);
		expect(recorded.calls[0]?.init?.headers?.['User-Agent']).toBe('example-app/2.3.0 (dev@example.org)');
	});

	it('refuses to be built without a compliant User-Agent', () => {
		const fetch = recordingFetch().fetch;
		expect(() => createWikimediaClient({ fetch } as never)).toThrow(ConfigError);
		expect(() => createWikimediaClient({ userAgent: '', fetch })).toThrow(ConfigError);
		expect(() => createWikimediaClient({ userAgent: 'example-app/1.0', fetch })).toThrow(ConfigError);
		expect(() =>
			createWikimediaClient({
				userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)',
				fetch,
			}),
		).toThrow(ConfigError);
	});

	it('refuses invalid limits', () => {
		const fetch = recordingFetch().fetch;
		expect(() =>
			createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch, limits: { actionConcurrency: 0 } }),
		).toThrow(ConfigError);
		expect(() =>
			createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch, limits: { requestsPerMinute: 0 } }),
		).toThrow(ConfigError);
		expect(() => createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch, timeoutMs: 0 })).toThrow(
			ConfigError,
		);
		for (const requestsPerSecond of [0, 2.5, -1, Number.NaN]) {
			expect(() =>
				createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch, limits: { requestsPerSecond } }),
			).toThrow(ConfigError);
		}
		expect(() => createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch, maxCooldownMs: -1 })).toThrow(
			ConfigError,
		);
	});

	it('names the module on a configuration error', () => {
		const fetch = recordingFetch().fetch;
		for (const config of [
			{ limits: { actionConcurrency: 0 } },
			{ limits: { requestsPerMinute: 0 } },
			{ limits: { minIntervalMs: -1 } },
			{ timeoutMs: 0 },
			{ slowRequest: { pauseMs: -1 } },
		]) {
			let error: unknown;
			try {
				createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch, ...config });
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(ConfigError);
			expect(error).toMatchObject({ provider: 'wikimedia' });
		}
	});
});

describe('call arguments', () => {
	it('rejects an unknown priority with TypeError and a bad per-request timeout with RangeError, without a request', async () => {
		const { client, calls } = clientWith(() => ({ body: {} }));
		expect(await rejectionOf(client.getJson(REST_URL, { priority: 'urgent' as never }))).toBeInstanceOf(
			TypeError,
		);
		expect(await rejectionOf(client.getJson(REST_URL, { priority: 'toString' as never }))).toBeInstanceOf(
			TypeError,
		);
		const badTimeout = await rejectionOf(client.action('www.wikidata.org', {}, { timeoutMs: 0 }));
		expect(badTimeout).toBeInstanceOf(RangeError);
		expect(badTimeout).not.toBeInstanceOf(ConfigError);
		expect(calls).toHaveLength(0);
	});

	it('accepts the three priorities', async () => {
		const { client, calls } = clientWith(() => ({ body: {} }));
		for (const priority of ['high', 'normal', 'low'] as const)
			await client.getJson(REST_URL, { priority });
		expect(calls).toHaveLength(3);
	});
});

describe('targets', () => {
	it('reads an error body behind a path variant of the Action endpoint, one request at a time', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			limits: { minIntervalMs: 0 },
			slowRequest: false,
		});
		const variants = [
			'https://www.wikidata.org/w/api.php/?action=query',
			'https://www.wikidata.org//w/api.php?action=query',
			'https://www.wikidata.org/w/api.php/x?action=query',
		].map((url) => rejectionOf(client.getJson(url)));
		for (let index = 0; index < variants.length; index++) {
			await tick(0);
			expect(held.calls).toHaveLength(index + 1);
			held.calls[index]?.respond(fakeResponse({ body: { error: { code: 'badvalue' } } }));
		}
		for (const error of await Promise.all(variants)) expect(error).toBeInstanceOf(WikimediaApiError);
	});

	it.each([
		'http://en.wikipedia.org/api/rest_v1/page/summary/Example',
		'https://example.org/api',
		'https://en.wikipedia.org.example.org/',
		'https://en.wikipedia.org@example.org/',
	])('rejects %s before any request', async (url) => {
		const { client, calls } = clientWith(() => ({ body: {} }));
		expect(await rejectionOf(client.getJson(url))).toBeInstanceOf(TypeError);
		expect(calls).toHaveLength(0);
	});
});

describe('the slot', () => {
	it('is held until the body is read', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			limits: { minIntervalMs: 0 },
			slowRequest: false,
		});

		const first = settle(client.getJson(`${ACTION_URL}&n=1`));
		void settle(client.getJson(`${ACTION_URL}&n=2`));
		await tick(0);

		const body = deferred<string>();
		const streaming: FetchResponseLike = { ...fakeResponse({ body: {} }), text: () => body.promise };
		held.calls[0]?.respond(streaming);
		await tick(5_000);
		// Headers are in, the body is not: the connection is still open.
		expect(held.calls).toHaveLength(1);

		body.resolve('{"done":true}');
		expect(await first).toEqual({ ok: true, value: { done: true } });
		await tick(0);
		expect(held.calls).toHaveLength(2);
	});

	it('uses the per-request timeout over the client default', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			timeoutMs: 20_000,
		});
		const outcome = settle(client.getJson(REST_URL, { timeoutMs: 2_000 }));
		await tick(1_999);
		expect(held.calls).toHaveLength(1);
		await tick(1);
		expect(await outcome).toMatchObject({ ok: false, error: { name: 'TimeoutError', timeoutMs: 2_000 } });
	});
});
