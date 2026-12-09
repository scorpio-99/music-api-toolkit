/** MusicBrainz stores an artist's Apple Music URL in the form of the artist's HOME storefront,
 *  so the lookup has to ask for every form it may have been entered under. */
export const DEFAULT_APPLE_STOREFRONTS: readonly string[] = Object.freeze([
	'us',
	'gb',
	'ie',
	'de',
	'fr',
	'se',
	'nl',
	'es',
	'it',
	'at',
	'ch',
	'jp',
	'au',
	'ca',
	'br',
	'pl',
	'dk',
]);

const APPLE_ARTIST_ID_PATTERN = /^\d+$/;

/**
 * The Apple Music artist id as a string of digits. Anything else throws `TypeError`: the id
 * is interpolated into a search query and into URLs, so only digits may pass.
 */
export function assertAppleArtistId(value: unknown): string {
	const id = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
	if (!APPLE_ARTIST_ID_PATTERN.test(id)) {
		throw new TypeError('An Apple Music artist id consists of digits only.');
	}
	return id;
}

/** Every URL form an artist may be stored under: one per storefront, plus the legacy iTunes
 *  form. One batched lookup covers them all in a single turn. */
export function appleArtistUrls(appleArtistId: string, storefronts: readonly string[]): string[] {
	return [
		...storefronts.map((storefront) => `https://music.apple.com/${storefront}/artist/${appleArtistId}`),
		`https://itunes.apple.com/us/artist/id${appleArtistId}`,
	];
}
