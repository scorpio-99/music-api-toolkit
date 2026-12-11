import type { Logger } from '../core/internal';
import type { AppleMusicTrackResource } from './types';

// The checks of the entries an answer lists: what the types promise about a top-level entry
// (an id, a name, a `type`) is made true here, and an entry that cannot be made so is dropped.

/** The top-level entries the types can promise something about: an `attributes` object with a
 *  string `name`. A nameless record does occur in the catalog; kept, it would break the one
 *  guarantee the types make for as long as the answer stays cached. */
export function keepNamed<T>(entries: unknown, logger: Logger): T[] {
	if (!Array.isArray(entries)) return [];
	const kept: T[] = [];
	for (const entry of entries as unknown[]) {
		const attributes = (entry as { attributes?: { name?: unknown } } | null)?.attributes;
		const id = (entry as { id?: unknown } | null)?.id;
		if (typeof id === 'string' && typeof attributes?.name === 'string') kept.push(entry as T);
		else
			logger.debug('apple-music: dropped a malformed entry', {
				id: typeof id === 'string' ? id : undefined,
			});
	}
	return kept;
}

/** `keepNamed`, with `type` set to the resource the endpoint was asked for: the wire leaves it
 *  out in places. Copies, because a cached envelope is shared between callers. */
export function stampList<T extends { readonly type: string }>(
	entries: unknown,
	type: T['type'],
	logger: Logger,
): T[] {
	return keepNamed<T>(entries, logger).map((entry) => ({ ...entry, type }));
}

/** The entries of an envelope's `data`, stamped like `stampList`. */
export function stampedData<T extends { readonly type: string }>(
	envelope: unknown,
	type: T['type'],
	logger: Logger,
): T[] {
	return stampList<T>((envelope as { data?: unknown } | null | undefined)?.data, type, logger);
}

/** The mixed `tracks` entries of an album or a playlist as returned: `type` comes from the
 *  wire here (it is the discriminator), an entry without one reads as a song, and an entry of
 *  any other type (a library song, a number) is dropped: the types promise one of the two. */
export function keepTracks(entries: unknown, logger: Logger): AppleMusicTrackResource[] {
	const tracks: AppleMusicTrackResource[] = [];
	for (const track of keepNamed<Record<string, unknown>>(entries, logger)) {
		if (track.type === undefined) {
			tracks.push({ ...track, type: 'songs' } as unknown as AppleMusicTrackResource);
		} else if (track.type === 'songs' || track.type === 'music-videos') {
			tracks.push(track as unknown as AppleMusicTrackResource);
		} else {
			logger.debug('apple-music: dropped a track of another type', { id: track.id });
		}
	}
	return tracks;
}
