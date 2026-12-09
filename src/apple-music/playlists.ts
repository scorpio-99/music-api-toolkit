import { tracksOf } from './albums';
import { fetchById, fetchByIds } from './ids';
import type { AppleMusicBatchOptions, AppleMusicPlaylistOptions, AppleMusicRequestOptions } from './options';
import type { Transport } from './transport';
import type { AppleMusicPlaylistResource, AppleMusicTrackResource } from './types';

export interface PlaylistMethods {
	/** `/playlists/{id}`; ids have the form `pl.…`. With `include: ['tracks']` the tracks mix
	 *  songs and music videos and are unchecked entries (`getPlaylistTracks` checks them).
	 *  `null` for an unknown id. */
	getPlaylist(id: string, options?: AppleMusicPlaylistOptions): Promise<AppleMusicPlaylistResource | null>;
	/** `/playlists?ids=`, in the caller's order. */
	getPlaylists(
		ids: readonly string[],
		options?: AppleMusicPlaylistOptions & AppleMusicBatchOptions,
	): Promise<AppleMusicPlaylistResource[]>;
	/** The playlist's `tracks` relationship: songs AND music videos, told apart by `type`,
	 *  each entry checked (a name, a `type`). `[]` for an unknown playlist. Shares the cache
	 *  entry of `getPlaylist(id, { include: ['tracks'] })`. Only what the playlist answer
	 *  carries: a `next` of the relationship is not followed. */
	getPlaylistTracks(id: string, options?: AppleMusicRequestOptions): Promise<AppleMusicTrackResource[]>;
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
		options?: AppleMusicRequestOptions,
	): Promise<AppleMusicTrackResource[]> {
		const playlist = await fetchById<AppleMusicPlaylistResource>(transport, id, {
			resource: 'playlists',
			query: { include: ['tracks'] },
			options,
			ttlMs: transport.ttl.playlistMs,
		});
		return tracksOf(playlist, transport);
	}

	return { getPlaylist, getPlaylists, getPlaylistTracks };
}
