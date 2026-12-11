import type { AppleMusicReadOptions } from './options';
import { stampList } from './paging';
import type { Transport } from './transport';
import type { AppleMusicGenreResource } from './types';

/** The id of the root node, "Music", which `/genres` lists alongside the real genres. */
export const APPLE_MUSIC_ROOT_GENRE_ID = '34';

export interface GenreMethods {
	/**
	 * The storefront's genre list, root node included (`APPLE_MUSIC_ROOT_GENRE_ID`). An empty list
	 * is returned but not stored: no storefront is without genres, so it is a partial answer
	 * that a long time to live would turn into a day of empty menus.
	 *
	 * A genre id means the same genre in every storefront; the SET differs (a storefront adds
	 * its regional genres and lacks others), and `getCharts({ genre })` answers 400 for an id
	 * the request's storefront does not carry. A genre menu with one storefront's names (say
	 * the `us` list) over another storefront's charts therefore needs both lists: take the
	 * names from `getGenres({ storefront: 'us' })` and keep only the ids that
	 * `getGenres()` of the chart's storefront lists as well. Never pass an id to
	 * `getCharts` that came from another storefront's list unfiltered.
	 */
	getGenres(options?: AppleMusicReadOptions): Promise<AppleMusicGenreResource[]>;
}

export function createGenreMethods(transport: Transport): GenreMethods {
	async function getGenres(options?: AppleMusicReadOptions): Promise<AppleMusicGenreResource[]> {
		const envelope = await transport.get({
			path: '/genres',
			options,
			ttlMs: transport.ttl.genresMs,
			expect: 'data',
			shouldStore: (answer) => {
				const data = (answer as { data?: unknown } | null)?.data;
				return Array.isArray(data) && data.length > 0;
			},
		});
		return stampList<AppleMusicGenreResource>(
			(envelope as { data?: unknown } | null)?.data,
			'genres',
			transport.logger,
		);
	}

	return { getGenres };
}
