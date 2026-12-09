import type { AppleMusicRequestOptions } from './options';
import { stampList } from './paging';
import type { Transport } from './transport';
import type { AppleMusicGenreResource } from './types';

/** The id of the root node, "Music", which `/genres` lists alongside the real genres. */
export const ROOT_MUSIC_GENRE_ID = '34';

export interface GenreMethods {
	/** The storefront's genre list, root node included (`ROOT_MUSIC_GENRE_ID`). An empty list
	 *  is returned but not stored: no storefront is without genres, so it is a partial answer
	 *  that a long time to live would turn into a day of empty menus. */
	getGenres(options?: AppleMusicRequestOptions): Promise<AppleMusicGenreResource[]>;
}

export function createGenreMethods(transport: Transport): GenreMethods {
	async function getGenres(options?: AppleMusicRequestOptions): Promise<AppleMusicGenreResource[]> {
		const envelope = await transport.get({
			path: '/genres',
			options,
			ttlMs: transport.ttl.genres,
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
