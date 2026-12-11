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

/** The platform timer, kept from before any test installs a driven one. */
const realSetTimeout = globalThis.setTimeout;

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
		expect(() =>
			createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch, throttle: { maxPauseMs: -1 } }),
		).toThrow(ConfigError);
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

describe('configuration: what is refused instead of ignored', () => {
	const fetch = recordingFetch().fetch;

	function messageOf(config: unknown): string {
		try {
			createWikimediaClient(config as never);
		} catch (error) {
			expect(error).toBeInstanceOf(ConfigError);
			expect(error).toMatchObject({ provider: 'wikimedia' });
			return (error as Error).message;
		}
		throw new Error('expected a ConfigError');
	}

	it('refuses a configuration that is no object with ConfigError, not a raw TypeError', () => {
		for (const config of [null, undefined, 'example-app/1.0 (dev@example.org)', 7]) {
			expect(messageOf(config)).toMatch(/^wikimedia: /);
		}
	});

	it('refuses an option it does not read, at the top and inside limits, throttle and slowRequest', () => {
		const base = { userAgent: TEST_USER_AGENT, fetch };
		expect(messageOf({ ...base, backoff: { baseMs: 1, maxMs: 1 } })).toBe(
			'wikimedia: unknown option `backoff`; the options are userAgent, fetch, logger, timeoutMs, limits, throttle, slowRequest, maxQueueMs, stallBreaker.',
		);
		expect(messageOf({ ...base, limits: { requestPerSecond: 2 } })).toContain(
			'unknown option `limits.requestPerSecond`',
		);
		expect(messageOf({ ...base, retry: { baseDelayMs: 1 } })).toContain('unknown option `retry`');
		expect(messageOf({ ...base, maxCooldownMs: 1 })).toContain('unknown option `maxCooldownMs`');
		expect(messageOf({ ...base, throttle: { baseMs: 1 } })).toContain('unknown option `throttle.baseMs`');
		expect(messageOf({ ...base, throttle: { attempts: 3 } })).toContain(
			'unknown option `throttle.attempts`',
		);
		expect(messageOf({ ...base, slowRequest: { threshold: 1 } })).toContain(
			'unknown option `slowRequest.threshold`',
		);
		expect(messageOf({ ...base, limits: 5 })).toBe('wikimedia: `limits` must be an object, got 5.');
		expect(messageOf({ ...base, throttle: null })).toBe(
			'wikimedia: `throttle` must not be null; leave it out for the default.',
		);
		expect(messageOf({ ...base, throttle: 5 })).toBe('wikimedia: `throttle` must be an object.');
		expect(messageOf({ ...base, slowRequest: true })).toBe(
			'wikimedia: `slowRequest` must be an object, got true.',
		);
	});

	it('prefixes every message with the module and names the option and the value', () => {
		const base = { userAgent: TEST_USER_AGENT, fetch };
		expect(messageOf({ ...base, timeoutMs: 0 })).toBe(
			'wikimedia: `timeoutMs` must be a positive number, got 0.',
		);
		expect(messageOf({ ...base, timeoutMs: '5' })).toBe(
			'wikimedia: `timeoutMs` must be a positive number, got string.',
		);
		expect(messageOf({ ...base, limits: { requestsPerSecond: 0 } })).toBe(
			'wikimedia: `limits.requestsPerSecond` must be a positive integer or false, got 0.',
		);
		expect(messageOf({ ...base, limits: { minIntervalMs: -1 } })).toBe(
			'wikimedia: `limits.minIntervalMs` must be a non-negative number, got -1.',
		);
		expect(messageOf({ ...base, throttle: { baseDelayMs: -1 } })).toBe(
			'wikimedia: `throttle.baseDelayMs` must be a non-negative number, got -1.',
		);
		expect(messageOf({ ...base, throttle: { maxDelayMs: Number.NaN } })).toBe(
			'wikimedia: `throttle.maxDelayMs` must be a non-negative number, got NaN.',
		);
		expect(messageOf({ ...base, slowRequest: { thresholdMs: -1 } })).toBe(
			'wikimedia: `slowRequest.thresholdMs` must be a non-negative number, got -1.',
		);
		expect(messageOf({ ...base, slowRequest: { pauseMs: Infinity } })).toBe(
			'wikimedia: `slowRequest.pauseMs` must be a non-negative number, got Infinity.',
		);
	});

	it('refuses throttle.maxPauseMs 0, which would switch every pause off', () => {
		expect(messageOf({ userAgent: TEST_USER_AGENT, fetch, throttle: { maxPauseMs: 0 } })).toBe(
			'wikimedia: `throttle.maxPauseMs` must be a positive number, got 0.',
		);
		expect(() =>
			createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch, throttle: { maxPauseMs: 1 } }),
		).not.toThrow();
		// The tolerated WAIT may be 0: it only decides between waiting and failing fast.
		expect(() =>
			createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch, throttle: { maxWaitMs: 0 } }),
		).not.toThrow();
	});
});

describe('throttle: the pause after a throttle answer that names no Retry-After', () => {
	it('starts at throttle.baseDelayMs and doubles up to throttle.maxDelayMs', async () => {
		vi.setSystemTime(0);
		const recorded = recordingFetch((_url, index) => (index < 2 ? { status: 503 } : { body: {} }));
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			slowRequest: false,
			limits: { minIntervalMs: 0, requestsPerSecond: 1_000 },
			throttle: { baseDelayMs: 2_000, maxDelayMs: 3_000 },
		});
		await rejectionOf(client.getJson(REST_URL));
		const second = settle(client.getJson(REST_URL));
		await tick(1_999);
		expect(recorded.calls).toHaveLength(1);
		await tick(1);
		expect(recorded.calls).toHaveLength(2);
		expect((await second).ok).toBe(false);
		// The second consecutive throttle: 4 s doubled, cut to the 3 s ceiling.
		const third = settle(client.getJson(REST_URL));
		await tick(2_999);
		expect(recorded.calls).toHaveLength(2);
		await tick(1);
		expect(recorded.calls).toHaveLength(3);
		expect((await third).ok).toBe(true);
	});
});

describe('a logger of the caller that fails', () => {
	const throwing = {
		debug: () => {
			throw new Error('logger.debug threw');
		},
		warn: () => {
			throw new Error('logger.warn threw');
		},
	};
	const rejecting = {
		debug: (async () => Promise.reject(new Error('logger.debug rejected'))) as () => void,
		warn: (async () => Promise.reject(new Error('logger.warn rejected'))) as () => void,
	};

	it('never replaces the outcome of a read and never leaves an unhandled rejection', async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			for (const logger of [throwing, rejecting]) {
				vi.setSystemTime(0);
				// The first Action answer is slow (a `debug` line) and fine; the second is a
				// throttle (a `warn` line).
				const recorded = recordingFetch(
					(_url, index) =>
						new Promise<FetchResponseLike>((resolve) => {
							setTimeout(
								() =>
									resolve(
										fakeResponse(
											index === 0
												? { body: { fine: true } }
												: { status: 429, headers: { 'Retry-After': '1' } },
										),
									),
								index === 0 ? 2_000 : 10,
							);
						}),
				);
				const client = createWikimediaClient({
					userAgent: TEST_USER_AGENT,
					fetch: recorded.fetch,
					logger,
				});

				const slow = settle(client.action('www.wikidata.org', { action: 'query' }));
				await tick(2_000);
				expect(await slow).toEqual({ ok: true, value: { fine: true } });

				const throttled = settle(client.getJson(REST_URL));
				await tick(100);
				const outcome = await throttled;
				expect(outcome.ok).toBe(false);
				expect((outcome as { error: unknown }).error).toBeInstanceOf(RateLimitError);
				// The pause the throttle started is in force although the line about it failed.
				const after = settle(client.getJson(REST_URL));
				await tick(900);
				expect(recorded.calls).toHaveLength(2);
				await tick(200);
				expect(recorded.calls).toHaveLength(3);
				await tick(100);
				await after;
			}
			// An unhandled rejection is reported once the microtasks have drained.
			await new Promise((resolve) => realSetTimeout(resolve, 20));
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});
});

describe('call arguments: wording', () => {
	it('names the module in every argument error and treats a null priority as a wrong one', async () => {
		const { client, calls } = clientWith(() => ({ body: {} }));
		const errors = [
			await rejectionOf(client.getJson(REST_URL, { priority: 'urgent' as never })),
			await rejectionOf(client.getJson(REST_URL, { priority: null as never })),
			await rejectionOf(client.getJson('https://example.org/x')),
			await rejectionOf(client.action('example.org', {})),
		];
		for (const error of errors) {
			expect(error).toBeInstanceOf(TypeError);
			expect((error as Error).message).toMatch(/^wikimedia: /);
		}
		const badTimeout = await rejectionOf(client.getJson(REST_URL, { timeoutMs: -1 }));
		expect(badTimeout).toBeInstanceOf(RangeError);
		expect((badTimeout as Error).message).toBe(
			'wikimedia: `timeoutMs` must be a positive number, got -1.',
		);
		expect(calls).toHaveLength(0);
	});
});

describe('invalid input that used to pass', () => {
	it('refuses Action parameters that are not strings, before any request', async () => {
		const { client, calls } = clientWith(() => ({ body: {} }));
		for (const params of [{ ids: undefined, n: '5' }, { n: 5 }, { flag: null }, { nested: { a: 'b' } }]) {
			const error = await rejectionOf(client.action('www.wikidata.org', params as never));
			expect(error, JSON.stringify(params)).toBeInstanceOf(TypeError);
			expect((error as Error).message).toMatch(/^wikimedia: the parameter `/);
		}
		for (const params of [null, 'action=query', ['a']]) {
			const error = await rejectionOf(client.action('www.wikidata.org', params as never));
			expect(error).toBeInstanceOf(TypeError);
		}
		expect(calls).toHaveLength(0);
	});

	it('refuses read options that are no object and a null timeout, before any request', async () => {
		const { client, calls } = clientWith(() => ({ body: {} }));
		for (const options of ['high', 5, null]) {
			expect(await rejectionOf(client.getJson(REST_URL, options as never))).toBeInstanceOf(TypeError);
		}
		expect(await rejectionOf(client.getJson(REST_URL, { timeoutMs: null as never }))).toBeInstanceOf(
			RangeError,
		);
		expect(calls).toHaveLength(0);
	});

	it('refuses null for a configuration value instead of taking its default', () => {
		const fetch = recordingFetch().fetch;
		for (const config of [
			{ timeoutMs: null },
			{ throttle: null },
			{ limits: { requestsPerSecond: null } },
			{ limits: { actionConcurrency: null } },
			{ slowRequest: { thresholdMs: null } },
		]) {
			let error: unknown;
			try {
				createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch, ...(config as object) });
			} catch (caught) {
				error = caught;
			}
			expect(error, JSON.stringify(config)).toBeInstanceOf(ConfigError);
			expect((error as ConfigError).message).toMatch(/^wikimedia: `.+` must not be null/);
		}
	});

	it('names the module on a User-Agent or fetch refusal as well', () => {
		for (const config of [
			{ userAgent: 'curl/8.0' },
			{ userAgent: { name: 'x y', version: '1', contact: 'dev@example.org' } },
			{ userAgent: TEST_USER_AGENT, fetch: 5 },
		]) {
			let error: unknown;
			try {
				createWikimediaClient(config as never);
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(ConfigError);
			expect(error).toMatchObject({ provider: 'wikimedia' });
			expect((error as Error).message).toMatch(/^wikimedia: /);
		}
	});
});
