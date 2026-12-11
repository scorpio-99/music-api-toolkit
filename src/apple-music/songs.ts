import { byIdMethods } from './ids';
import type { AppleMusicBatchOptions, AppleMusicSongOptions } from './options';
import type { Transport } from './transport';
import type { AppleMusicId, AppleMusicSongResource } from './types';

/** The song reads of `AppleMusicClient`. */
export interface AppleMusicSongMethods {
	/** `/songs/{id}`. `null` for an id this storefront does not carry (HTTP 404, remembered
	 *  for `ttl.notFoundMs`; it never throws). */
	getSong(id: AppleMusicId, options?: AppleMusicSongOptions): Promise<AppleMusicSongResource | null>;
	/**
	 * `/songs?ids=`, in the caller's order. With `include: ['artists']` every song carries one
	 * relationship entry per real performer, in credit order, with name and artwork — the only
	 * correct way to split a credit: no string rule separates a collaboration from a band
	 * whose name contains a comma or `&`. An artist Apple parks in the track TITLE
	 * ("… (feat. X)") has no entry.
	 */
	getSongs(
		ids: readonly AppleMusicId[],
		options?: AppleMusicSongOptions & AppleMusicBatchOptions,
	): Promise<readonly AppleMusicSongResource[]>;
}

export function createSongMethods(transport: Transport): AppleMusicSongMethods {
	const songs = byIdMethods<AppleMusicSongResource, AppleMusicSongOptions>(transport, 'songs');
	return { getSong: songs.one, getSongs: songs.many };
}
