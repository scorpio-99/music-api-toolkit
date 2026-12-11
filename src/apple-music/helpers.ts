import { decodeHtmlEntities } from '../core/internal';
import type {
	AppleMusicArtwork,
	AppleMusicNested,
	AppleMusicPreviewAsset,
	AppleMusicSongResource,
	AppleMusicTrackResource,
} from './types';

// Pure functions over the resource types. Nothing here touches the network or a client; each
// one encodes a catalog trap that is otherwise rediscovered by every consumer.

export interface AppleMusicSongSummary {
	readonly id: string;
	readonly name: string;
	/** The flattened credit string, NOT a list of performers. */
	readonly artistName: string;
	/** One entry per relationship entry: the real performers, in credit order. Empty unless
	 *  the song was fetched with `include: ['artists']`. */
	readonly artists: readonly {
		readonly id: string;
		readonly name?: string;
		readonly artwork?: AppleMusicArtwork;
	}[];
	/** From the `albums` relationship, else parsed from `url`. */
	readonly albumId?: string;
	readonly albumName?: string;
	/** `undefined` (never 0, never NaN) when Apple omits the duration. */
	readonly durationMs?: number;
	readonly previewUrl?: string;
	readonly artwork?: AppleMusicArtwork;
	readonly releaseDate?: string;
	readonly isExplicit: boolean;
	readonly url?: string;
}

/** A value under `key`, or nothing at all when it is `undefined`: an absent field stays absent
 *  in a result, never present as `undefined`. */
function field<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
	return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

/** The first usable preview of a song or a music video; `undefined` when the storefront has
 *  none (also the case before release). On a music video it is a VIDEO file. Takes a nested
 *  entry as well. */
export function appleMusicPreviewOf(
	resource: AppleMusicTrackResource | AppleMusicNested<AppleMusicTrackResource> | null | undefined,
): AppleMusicPreviewAsset | undefined {
	return resource?.attributes?.previews?.find(
		(preview) => typeof preview?.url === 'string' && preview.url !== '',
	);
}

/** Whether an entry of a mixed `tracks` array is a music video. Its preview is a video file:
 *  it must not reach an audio player. Takes a nested entry as well. */
export function isAppleMusicMusicVideoTrack<T extends { type?: string }>(
	track: T,
): track is Extract<T, { type?: 'music-videos' }> {
	return track?.type === 'music-videos';
}

/**
 * The album id inside a song's page URL, `…/album/<slug>/<albumId>?i=<songId>`. Songs inside
 * artist views and charts carry no `albums` relationship: the URL is the only place the album
 * id is. `undefined` for anything that is not an album or song page URL.
 */
export function appleMusicAlbumIdFromSongUrl(url: string | undefined | null): string | undefined {
	if (typeof url !== 'string') return undefined;
	const match = /\/album\/(?:[^/?#]+\/)?([A-Za-z0-9.]+)(?:[?#]|$)/.exec(url);
	if (!match) return undefined;
	const id = match[1] as string;
	// Without a slug only a numeric segment can be told from one.
	return /\/album\/[^/?#]+\/[^/?#]+/.test(url) || /^\d+$/.test(id) ? id : undefined;
}

/**
 * A song as one flat record. Fixes three recurring mistakes in one place: a missing duration
 * stays `undefined`, the album id falls back to the page URL, and the performers come from the
 * `artists` relationship instead of a split of the credit string.
 */
export function flattenAppleMusicSong(song: AppleMusicSongResource): AppleMusicSongSummary {
	const { attributes, relationships } = song;
	const duration = attributes.durationInMillis;
	return {
		id: song.id,
		name: attributes.name,
		artistName: attributes.artistName ?? '',
		artists: (relationships?.artists?.data ?? []).map((artist) => ({
			id: artist.id,
			...field('name', artist.attributes?.name),
			...field('artwork', artist.attributes?.artwork),
		})),
		...field(
			'albumId',
			relationships?.albums?.data?.[0]?.id ?? appleMusicAlbumIdFromSongUrl(attributes.url),
		),
		...field('albumName', attributes.albumName),
		...field(
			'durationMs',
			typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : undefined,
		),
		...field('previewUrl', appleMusicPreviewOf(song)?.url),
		...field('artwork', attributes.artwork),
		...field('releaseDate', attributes.releaseDate),
		isExplicit: attributes.contentRating === 'explicit',
		...field('url', attributes.url),
	};
}

/**
 * Apple's date-only strings ('2026', '2026-03', '2026-03-14') as calendar parts; `null` for
 * anything else. A release date is a calendar day, not an instant: `new Date('2026-01-01')` is
 * UTC midnight, which west of UTC is still the previous year and east of UTC makes a release
 * dated today read as "not yet" for hours. Compare the parts, or build a local date from them.
 */
export function parseAppleMusicReleaseDate(
	value: string | undefined | null,
): { readonly year: number; readonly month?: number; readonly day?: number } | null {
	if (typeof value !== 'string') return null;
	const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(value.trim());
	if (!match) return null;
	const parts: { year: number; month?: number; day?: number } = { year: Number(match[1]) };
	if (match[2] !== undefined) {
		const month = Number(match[2]);
		if (month < 1 || month > 12) return null;
		parts.month = month;
	}
	if (match[3] !== undefined) {
		const day = Number(match[3]);
		// The real length of that month, from a date built in UTC so no zone can shift it.
		const daysInMonth = new Date(Date.UTC(parts.year, parts.month as number, 0)).getUTCDate();
		if (day < 1 || day > daysInMonth) return null;
		parts.day = day;
	}
	return parts;
}

/**
 * Plain text from editorial notes and playlist descriptions, which carry inline HTML and
 * entities: `<br>` and the end of a paragraph become line breaks, every other tag is dropped,
 * entities are decoded. `null` when nothing is left. A `<` that opens no tag (`1 < 2`) is
 * text and stays.
 *
 * Not HTML-safe: decoded entities give back `<`, `>` and `&` (`&lt;b&gt;` becomes `<b>`).
 * Escape the result before putting it into markup.
 */
export function appleMusicEditorialText(html: string | undefined | null): string | null {
	if (typeof html !== 'string') return null;
	const text = decodeHtmlEntities(
		html
			.replace(/<br\s*\/?>/gi, '\n')
			.replace(/<\/p\s*>/gi, '\n\n')
			// Tags go before the entities are decoded: an encoded `&lt;b&gt;` is text. A tag
			// starts with a letter (or `/` and a letter) and holds no second `<`.
			.replace(/<\/?[a-z][^<>]*>/gi, ''),
	)
		.replace(/[^\S\n]+/g, ' ')
		.replace(/ ?\n ?/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
	return text === '' ? null : text;
}
