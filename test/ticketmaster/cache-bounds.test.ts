import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CoreModule from '../../src/core/internal';
import type { Cache } from '../../src/core/index';
import { DEFAULT_MEMORY_CACHE_MAX_BYTES } from '../../src/core/index';
import { TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS } from '../../src/ticketmaster/index';
import { NOW, eventsBody, rawEvent, recordingCache, respond, settle, testClient } from './fixtures';

const made = vi.hoisted(() => ({ caches: [] as { cache: unknown; defaults: unknown }[] }));

// The cache a client creates for itself is not reachable from outside: the factory is watched.
vi.mock('../../src/core/internal', async (importOriginal) => {
	const core = await importOriginal<typeof CoreModule>();
	return {
		...core,
		resolveCache: (...args: Parameters<typeof core.resolveCache>) => {
			const cache = core.resolveCache(...args);
			made.caches.push({ cache, defaults: args[2] });
			return cache;
		},
	};
});

const HOUR = 60 * 60 * 1000;

beforeEach(() => {
	made.caches.length = 0;
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("the client's own cache", () => {
	it('is bounded by size and keeps nothing past ttl.maxStaleMs (24 hours by default)', () => {
		testClient(() => respond(200, {}));
		testClient(() => respond(200, {}), { ttl: { maxStaleMs: HOUR } });
		expect(made.caches.map((entry) => entry.defaults)).toEqual([
			{ maxStaleMs: TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS, maxBytes: DEFAULT_MEMORY_CACHE_MAX_BYTES },
			{ maxStaleMs: HOUR, maxBytes: DEFAULT_MEMORY_CACHE_MAX_BYTES },
		]);
	});

	it('drops an event list a day after it was fetched, read or not', async () => {
		// The key the client writes, read off a recording cache (it does not depend on the cache).
		const recording = recordingCache();
		await settle(
			testClient(() => respond(200, eventsBody([rawEvent()])), {
				cache: recording.cache,
			}).client.getEventsByVenue('V1'),
		);
		const key = recording.keys[0] as string;

		made.caches.length = 0;
		const { client } = testClient(() => respond(200, eventsBody([rawEvent()])));
		await settle(client.getEventsByVenue('V1'));
		const cache = made.caches[0]?.cache as Cache;
		expect(await cache.peek(key)).not.toBeNull();

		// Past its TTL (3 h) but inside the day: kept, it may still answer a failed read.
		vi.setSystemTime(NOW + 23 * HOUR);
		expect(await cache.peek(key)).not.toBeNull();
		// Past the day: gone, with no read of it in between.
		vi.setSystemTime(NOW + 24 * HOUR + 60_001);
		expect(await cache.peek(key)).toBeNull();
	});
});
