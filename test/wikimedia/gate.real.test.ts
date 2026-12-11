import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../../src/core/index';
import { createWikimediaClient } from '../../src/wikimedia/index';
import { fakeResponse } from '../core/helpers';
import { ACTION_URL, METRICS_URL, REST_URL, TEST_USER_AGENT } from './helpers';

// REAL timers: the second budget is a promise about real time ("below 5 requests a second"),
// and a driven clock cannot show a window that ends a millisecond early.

describe('the second budget on real timers', () => {
	it('starts at most 4 requests in ANY span of a second, three lanes busy, default limits', async () => {
		const sent: { mono: number; wall: number }[] = [];
		const fetch: FetchLike = async () => {
			sent.push({ mono: performance.now(), wall: Date.now() });
			return fakeResponse({ body: {} });
		};
		// The first requests of a process run the request path cold: compiled while measured, a
		// late stamp shortens the span the limiter kept. One request per lane through another
		// client (its own limits) warms that path first.
		const warm = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: async () => fakeResponse({ body: {} }),
		});
		await Promise.all([
			warm.getJson(`${ACTION_URL}&n=warm`),
			warm.getJson(REST_URL),
			warm.getJson(METRICS_URL),
		]);
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch });

		const reads: Promise<unknown>[] = [];
		for (let n = 0; n < 6; n++) {
			reads.push(client.getJson(`${ACTION_URL}&n=${n}`));
			reads.push(client.getJson(`${REST_URL}${n}`));
			reads.push(client.getJson(`${METRICS_URL}?n=${n}`));
		}
		await Promise.all(reads);
		expect(sent).toHaveLength(18);

		for (const clock of ['mono', 'wall'] as const) {
			const times = sent.map((stamp) => stamp[clock]).sort((a, b) => a - b);
			// The fifth request after any request leaves more than a second later; on the wall
			// clock, which counts whole milliseconds, at least a second.
			for (let index = 0; index + 4 < times.length; index++) {
				const span = (times[index + 4] as number) - (times[index] as number);
				if (clock === 'mono') expect(span).toBeGreaterThan(1_000);
				else expect(span).toBeGreaterThanOrEqual(1_000);
			}
		}
		// The budget is used, not undercut: 18 requests take four waits of about a second.
		const took = (sent[17]?.mono ?? 0) - (sent[0]?.mono ?? 0);
		expect(took).toBeLessThan(4 * 1_005 + 500);
	}, 20_000);
});
