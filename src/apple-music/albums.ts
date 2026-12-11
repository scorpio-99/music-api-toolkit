import { byIdMethods, fetchById } from './ids';
import type { AppleMusicAlbumOptions, AppleMusicBatchOptions, AppleMusicTracksOptions } from './options';
import { collectTracks } from './paging';
import type { Transport } from './transport';
import type { AppleMusicAlbumResource, AppleMusicId, AppleMusicTrackList } from './types';

/** The album reads of `AppleMusicClient`. */
export interface AppleMusicAlbumMethods {
	/** `/albums/{id}`. `null` for an id this storefront does not carry (HTTP 404, remembered
	 *  for `ttl.notFoundMs`; it never throws). */
	getAlbum(id: AppleMusicId, options?: AppleMusicAlbumOptions): Promise<AppleMusicAlbumResource | null>;
	/** `/albums?ids=`, in the caller's order, without the ids Apple did not return. */
	getAlbums(
		ids: readonly AppleMusicId[],
		options?: AppleMusicAlbumOptions & AppleMusicBatchOptions,
	): Promise<readonly AppleMusicAlbumResource[]>;
	/** The album's `tracks` relationship, whole: songs AND music videos, told apart by `type`,
	 *  each entry checked (a name, a `type`). The first page shares the cache entry of
	 *  `getAlbum(id, { include: ['tracks'] })`; a `next` of the relationship is followed for up
	 *  to `maxPages` pages (default `APPLE_MUSIC_DEFAULT_TRACK_PAGES`), each a cache entry of its
	 *  own. `truncated: true` (with the unread `next`) when the list is not known to be whole
	 *  (see `AppleMusicTrackList`); `{ data: [], truncated: false, missing: true }` for an unknown
	 *  album. The `next` of an included relationship is per Apple documentation, unverified
	 *  against the live API. */
	getAlbumTracks(id: AppleMusicId, options?: AppleMusicTracksOptions): Promise<AppleMusicTrackList>;
}

export function createAlbumMethods(transport: Transport): AppleMusicAlbumMethods {
	const albums = byIdMethods<AppleMusicAlbumResource, AppleMusicAlbumOptions>(transport, 'albums');

	async function getAlbumTracks(
		id: AppleMusicId,
		options?: AppleMusicTracksOptions,
	): Promise<AppleMusicTrackList> {
		return collectTracks(
			transport,
			(withTicket) =>
				fetchById<AppleMusicAlbumResource>(transport, id, {
					resource: 'albums',
					query: { include: ['tracks'] },
					options: withTicket,
					ttlMs: transport.ttl.albumMs,
				}),
			{ kind: 'albums', options, ttlMs: transport.ttl.albumMs },
		);
	}

	return { getAlbum: albums.one, getAlbums: albums.many, getAlbumTracks };
}
