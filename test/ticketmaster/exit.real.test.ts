import { describe, expect, it } from 'vitest';
import { RateLimitError, StalledError, TimeoutError } from '../../src/core/index';
import type { FetchLike } from '../../src/core/index';
import { createTicketmasterClient } from '../../src/ticketmaster/index';
import { deferred } from '../core/helpers';
import { API_KEY, eventsBody, rawEvent, respond, throttled } from './fixtures';

/** Timers and immediates the event loop is waiting on: what keeps a Node process alive. */
function pendingTimers(): number {
	return process.getActiveResourcesInfo().filter((name) => name === 'Timeout' || name === 'Immediate')
		.length;
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(error: unknown) => error,
	);
}

describe('process exit on real timers', () => {
	it('leaves nothing that keeps the process alive: after reads, a long Retry-After, a stall and a queue bound', async () => {
		const before = pendingTimers();
		const page = (count: number) =>
			Array.from({ length: count }, (_, index) => rawEvent({ id: `E${String(index)}` }));

		// Reads with a page walk (a macrotask between pages) and paced turns.
		const answering: FetchLike = async (url) =>
			new URL(url).searchParams.get('page') === null
				? respond(200, eventsBody(page(200)))
				: respond(200, eventsBody(page(3)));
		const reads = createTicketmasterClient({
			apiKey: API_KEY,
			fetch: answering,
			rateLimit: { requestsPerSecond: 20, minIntervalMs: 10 },
		});
		await Promise.all([reads.listEvents({ venueId: 'V1' }), reads.getEventsByVenue('V2')]);

		// A 429 that asks for 30 s: refused, the pause is a mark on the clock, not a timer.
		const declined = createTicketmasterClient({
			apiKey: API_KEY,
			fetch: async () => throttled('SpikeArrestViolation', { 'Retry-After': '30' }),
		});
		expect(await failure(declined.searchEvents({ countryCode: 'DE' }))).toBeInstanceOf(RateLimitError);
		expect(await failure(declined.searchEvents({ countryCode: 'FR' }))).toBeInstanceOf(RateLimitError);

		// A host that never answers: two timeouts, then the breaker refuses.
		const hanging = createTicketmasterClient({
			apiKey: API_KEY,
			fetch: () => deferred<never>().promise,
			timeoutMs: 30,
			retry: { attempts: 1 },
			rateLimit: { requestsPerSecond: 20, minIntervalMs: 50 },
		});
		const stalled = await Promise.all(
			['DE', 'FR', 'NL'].map((countryCode) => failure(hanging.searchEvents({ countryCode }))),
		);
		expect(stalled[0]).toBeInstanceOf(TimeoutError);
		expect(stalled[2]).toBeInstanceOf(StalledError);

		// Reads that run out of queue time.
		const bounded = createTicketmasterClient({
			apiKey: API_KEY,
			fetch: answering,
			maxQueueMs: 20,
			rateLimit: { requestsPerSecond: 1, minIntervalMs: 200 },
		});
		const queued = await Promise.all(
			['DE', 'FR', 'NL'].map((countryCode) => failure(bounded.searchEvents({ countryCode }))),
		);
		expect(queued.filter((error) => error instanceof TimeoutError)).toHaveLength(2);

		expect(pendingTimers()).toBeLessThanOrEqual(before);
	});
});
