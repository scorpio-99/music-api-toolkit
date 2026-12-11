import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../../src/core/index';
import { createMusicBrainzClient } from '../../src/musicbrainz/index';
import { fakeResponse } from '../core/helpers';
import { MBID_A, MBID_B, MBID_C, TEST_USER_AGENT, mbArtist } from './helpers';

// REAL timers: "one request a second" is a promise about real time, and a driven clock cannot
// show a gap that ends a millisecond early.

describe('pacing on real timers', () => {
	it('keeps more than a second between request starts at the allowed floor', async () => {
		// The first lookups of a process run the request path cold: compiled while measured, a
		// late stamp shortens the gap the limiter kept. One lookup through another client warms
		// that path first.
		await createMusicBrainzClient({
			userAgent: TEST_USER_AGENT,
			fetch: async () => fakeResponse(mbArtist()),
		}).getArtistUrlRelations(MBID_A);
		// Several clients at different phases of the millisecond: the early end of a gap shows
		// only where the first request falls late in a wall-clock millisecond.
		await Promise.all(
			Array.from({ length: 8 }, async (_, phase) => {
				await new Promise<void>((resolve) => setTimeout(resolve, phase * 7.3));
				const own: { mono: number; wall: number }[] = [];
				const ownFetch: FetchLike = async () => {
					own.push({ mono: performance.now(), wall: Date.now() });
					return fakeResponse(mbArtist());
				};
				const client = createMusicBrainzClient({
					userAgent: TEST_USER_AGENT,
					fetch: ownFetch,
					minIntervalMs: 1_000,
				});
				await Promise.all([MBID_A, MBID_B, MBID_C].map((mbid) => client.getArtistUrlRelations(mbid)));
				expect(own).toHaveLength(3);
				for (let index = 1; index < own.length; index++) {
					expect((own[index]?.mono ?? 0) - (own[index - 1]?.mono ?? 0)).toBeGreaterThan(1_000);
					expect((own[index]?.wall ?? 0) - (own[index - 1]?.wall ?? 0)).toBeGreaterThanOrEqual(
						1_000,
					);
				}
			}),
		);
	}, 20_000);
});
