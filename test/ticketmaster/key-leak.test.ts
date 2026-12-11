import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkError } from '../../src/core/index';
import type { FetchLike, Logger } from '../../src/core/index';
import { TicketmasterIncompleteResultError, createTicketmasterClient } from '../../src/ticketmaster/index';
import { NOW, settle } from './fixtures';

/** A key with every character that changes under percent-encoding. */
const KEY = 'sEcr3t+key/with=chars&x';

/** Everything reachable from `value` as text: every own property (enumerable or not), the
 *  cause chain, messages and stacks. */
function deepText(value: unknown, seen = new Set<unknown>()): string {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return String(value);
	if (seen.has(value)) return '';
	seen.add(value);
	let text = '';
	for (const key of Reflect.ownKeys(value)) {
		try {
			text += `|${String(key)}=${deepText((value as Record<PropertyKey, unknown>)[key], seen)}`;
		} catch {
			// A throwing getter exposes nothing.
		}
	}
	if (value instanceof Error) text += `|message=${value.message}|stack=${String(value.stack)}`;
	return text;
}

function carriesKey(text: string): boolean {
	return text.includes(KEY) || text.includes(encodeURIComponent(KEY)) || text.includes('sEcr3t');
}

const REJECTIONS: [string, (url: string) => unknown][] = [
	[
		'an Error with the URL in its message',
		(url) => new Error(`request to ${url} failed, reason: ECONNRESET`),
	],
	[
		'a TypeError whose cause quotes the URL',
		(url) => new TypeError('fetch failed', { cause: new Error(`connect failed ${url}`) }),
	],
	[
		'an Error with the URL in `config.url` and `request.responseURL`',
		(url) =>
			Object.assign(new Error('Network Error'), { config: { url }, request: { responseURL: url } }),
	],
	['a plain object with a `url` field', (url) => ({ message: 'failed', url })],
	['a string', (url) => `failed ${url}`],
	[
		'an Error whose stack names the URL',
		(url) => {
			const error = new Error('boom');
			error.stack = `Error: boom\n at fetch (${url})`;
			return error;
		},
	],
];

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('the API key and a rejected fetch', () => {
	for (const [label, make] of REJECTIONS) {
		it(`is nowhere in the thrown error for ${label}`, async () => {
			const lines: string[] = [];
			const record = (message: string, context?: Record<string, unknown>): void => {
				lines.push(`${message} ${inspect(context, { depth: 9 })}`);
			};
			const logger: Logger = { debug: record, warn: record };
			let sawKey = false;
			const fetch: FetchLike = (url) => {
				sawKey ||= url.includes(encodeURIComponent(KEY));
				return Promise.reject(make(url));
			};
			const client = createTicketmasterClient({
				apiKey: KEY,
				fetch,
				logger,
				cache: false,
				retry: { attempts: 1 },
				rateLimit: { requestsPerSecond: 500, minIntervalMs: 0 },
				// Every request here fails at the connection: the breaker would refuse the later
				// ones without a fetch, and the rejection under test would not be reached.
				stallBreaker: false,
			});

			const single = await settle(client.getEventsByVenue('V1').catch((error: unknown) => error));
			expect(sawKey).toBe(true);
			expect(single).toBeInstanceOf(NetworkError);

			// Two chunks, the second one failing too: the cause travels inside another error.
			const many = await settle(
				client
					.getEventsByAttraction(Array.from({ length: 60 }, (_, index) => `A${String(index)}`))
					.catch((error: unknown) => error),
			);
			expect(many).toBeInstanceOf(NetworkError);

			for (const error of [single, many]) {
				const everything = [
					deepText(error),
					inspect(error, { depth: 9, showHidden: true }),
					JSON.stringify(error),
					lines.join('\n'),
				].join('\n');
				expect(carriesKey(everything), everything).toBe(false);
			}
		});
	}

	it('is nowhere in an incomplete result whose cause is a rejected fetch', async () => {
		let calls = 0;
		const fetch: FetchLike = (url) => {
			if (calls++ === 0) {
				return Promise.resolve({
					ok: true,
					status: 200,
					headers: { get: () => null },
					json: async () => ({}),
					text: async () => '{}',
				});
			}
			return Promise.reject(
				Object.assign(new TypeError('fetch failed', { cause: new Error(`connect ${url}`) }), {
					input: url,
				}),
			);
		};
		const client = createTicketmasterClient({
			apiKey: KEY,
			fetch,
			cache: false,
			retry: { attempts: 1 },
			rateLimit: { requestsPerSecond: 500, minIntervalMs: 0 },
		});
		const error = await settle(
			client
				.getEventsByAttraction(Array.from({ length: 60 }, (_, index) => `A${String(index)}`))
				.catch((caught: unknown) => caught),
		);
		expect(error).toBeInstanceOf(TicketmasterIncompleteResultError);
		expect((error as Error).cause).toBeInstanceOf(NetworkError);
		expect(carriesKey(deepText(error) + inspect(error, { depth: 9, showHidden: true }))).toBe(false);
	});

	it('is taken out by value: a rejection that names the bare key, not the URL', async () => {
		const lines: string[] = [];
		const logger: Logger = {
			debug: (message, context) => lines.push(message + JSON.stringify(context ?? {})),
			warn: (message, context) => lines.push(message + JSON.stringify(context ?? {})),
		};
		// The key alone, in running text and in base64: nothing the request URL would give away.
		const fetch: FetchLike = () =>
			Promise.reject(
				new Error(`credential ${KEY} refused`, {
					cause: new Error(`header x-key ${Buffer.from(KEY).toString('base64')}`),
				}),
			);
		const client = createTicketmasterClient({
			apiKey: KEY,
			fetch,
			logger,
			cache: false,
			retry: { attempts: 1 },
			rateLimit: { requestsPerSecond: 500, minIntervalMs: 0 },
		});
		const error = await settle(client.getEvent('E1').catch((caught: unknown) => caught));
		expect(error).toBeInstanceOf(NetworkError);
		const everything = [
			deepText(error),
			inspect(error, { depth: 9, showHidden: true }),
			lines.join('\n'),
		].join('\n');
		expect(carriesKey(everything), everything).toBe(false);
		expect(everything).not.toContain(Buffer.from(KEY).toString('base64'));
	});

	for (const [violation, status] of [
		['SpikeArrestViolation', 429],
		['QuotaViolation', 429],
		['InvalidApiKey', 401],
	] as const) {
		it(`is taken out of a gateway error code that echoes it (${violation})`, async () => {
			const lines: string[] = [];
			const logger: Logger = {
				debug: (message, context) => lines.push(message + JSON.stringify(context ?? {})),
				warn: (message, context) => lines.push(message + JSON.stringify(context ?? {})),
			};
			const payloads: unknown[] = [];
			const fetch: FetchLike = (url) => {
				const body = JSON.stringify({
					fault: { detail: { errorcode: `${url} key ${KEY} policies.ratelimit.${violation}` } },
				});
				return Promise.resolve({
					ok: false,
					status,
					headers: { get: () => null },
					json: async () => JSON.parse(body) as unknown,
					text: async () => body,
				});
			};
			const client = createTicketmasterClient({
				apiKey: KEY,
				fetch,
				logger,
				cache: false,
				retry: { attempts: 1, throttleAttempts: 1 },
				rateLimit: { requestsPerSecond: 500, minIntervalMs: 0 },
				onRateLimit: (event) => payloads.push(event),
			});
			const error = await settle(client.getEvent('E1').catch((caught: unknown) => caught));
			expect(error).toMatchObject({ status });
			// The classification still reads the code.
			expect(String((error as { code?: string }).code)).toContain(violation);
			const everything = [
				deepText(error),
				inspect(error, { depth: 9, showHidden: true }),
				JSON.stringify(payloads),
				lines.join('\n'),
			].join('\n');
			expect(carriesKey(everything), everything).toBe(false);
		});
	}
});
