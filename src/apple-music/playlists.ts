import { fetchById, fetchByIds } from './ids';
import type { AppleMusicBatchOptions, AppleMusicPlaylistOptions } from './options';
import type { Transport } from './transport';
import type { AppleMusicPlaylistResource } from './types';

export interface PlaylistMethods {
	/** `/playlists/{id}`; ids have the form `pl.…`. With `include: ['tracks']` the tracks mix
	 *  songs and music videos. `null` for an unknown id. */
	getPlaylist(id: string, options?: AppleMusicPlaylistOptions): Promise<AppleMusicPlaylistResource | null>;
	/** `/playlists?ids=`, in the caller's order. */
	getPlaylists(
		ids: readonly string[],
		options?: AppleMusicPlaylistOptions & AppleMusicBatchOptions,
	): Promise<AppleMusicPlaylistResource[]>;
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
			ttlMs: transport.ttl.playlist,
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
			ttlMs: transport.ttl.playlist,
			chunkSize: options?.chunkSize,
		});
	}

	return { getPlaylist, getPlaylists };
}
