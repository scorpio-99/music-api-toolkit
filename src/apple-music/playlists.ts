import { fetchById, fetchByIds } from './ids';
import type { AppleMusicBatchOptions, AppleMusicPlaylistOptions, AppleMusicTracksOptions } from './options';
import { collectTracks } from './paging';
import type { Transport } from './transport';
import type { AppleMusicPlaylistResource, AppleMusicTrackList } from './types';

export interface PlaylistMethods {
	/** `/playlists/{id}`; ids have the form `pl.…`. With `include: ['tracks']` the tracks mix
	 *  songs and music videos and are unchecked entries (`getPlaylistTracks` checks them).
	 *  `null` for an unknown id (HTTP 404, remembered for `ttl.notFoundMs`; it never throws). */
	getPlaylist(id: string, options?: AppleMusicPlaylistOptions): Promise<AppleMusicPlaylistResource | null>;
	/** `/playlists?ids=`, in the caller's order. */
	getPlaylists(
		ids: readonly string[],
		options?: AppleMusicPlaylistOptions & AppleMusicBatchOptions,
	): Promise<AppleMusicPlaylistResource[]>;
	/** The playlist's `tracks` relationship, whole: songs AND music videos, told apart by
	 *  `type`, each entry checked (a name, a `type`). The first page shares the cache entry of
	 *  `getPlaylist(id, { include: ['tracks'] })`; a `next` of the relationship is followed for
	 *  up to `maxPages` pages (default `APPLE_MUSIC_DEFAULT_TRACK_PAGES`), each a cache entry of its
	 *  own. `truncated: true` (with the unread `next`) when the list is not known to be whole (see `AppleMusicTrackList`); `{ data: [],
	 *  truncated: false, missing: true }` for an unknown playlist. The `next` of an included relationship is
	 *  per Apple documentation, unverified against the live API. */
	getPlaylistTracks(id: string, options?: AppleMusicTracksOptions): Promise<AppleMusicTrackList>;
}

export function createPlaylistMethods(transport: Transport): PlaylistMethods {
	function getPlaylist(
		id: string,
		options?: AppleMusicPlaylistOptions,
	): Promise<AppleMusicPlaylistResource | null> {
		return fetchById<AppleMusicPlaylistResource>(transport, id, {
			resource: 'playlists',
			query: { include: options?.include, extend: options?.extend },
			options,
			ttlMs: transport.ttl.playlistMs,
		});
	}

	function getPlaylists(
		ids: readonly string[],
		options?: AppleMusicPlaylistOptions & AppleMusicBatchOptions,
	): Promise<AppleMusicPlaylistResource[]> {
		return fetchByIds<AppleMusicPlaylistResource>(transport, ids, {
			resource: 'playlists',
			query: { include: options?.include, extend: options?.extend },
			options,
			ttlMs: transport.ttl.playlistMs,
			chunkSize: options?.chunkSize,
		});
	}

	async function getPlaylistTracks(
		id: string,
		options?: AppleMusicTracksOptions,
	): Promise<AppleMusicTrackList> {
		return collectTracks(
			transport,
			(withTicket) =>
				fetchById<AppleMusicPlaylistResource>(transport, id, {
					resource: 'playlists',
					query: { include: ['tracks'] },
					options: withTicket,
					ttlMs: transport.ttl.playlistMs,
				}),
			{ options, ttlMs: transport.ttl.playlistMs },
		);
	}

	return { getPlaylist, getPlaylists, getPlaylistTracks };
}
