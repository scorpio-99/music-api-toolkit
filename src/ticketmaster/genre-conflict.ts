import type { TicketmasterGenreLabels } from './model';

// Two free-form label sets are compared: an artist's genres from any catalog, and the
// genre / sub-genre of a Ticketmaster classification. The check is token overlap after
// normalisation, with alias groups for families that are split differently per provider.
// Labels are expected in English / Latin script.

const STOP_WORDS: ReadonlySet<string> = new Set(['music', 'and', 'the', 'a', 'de', 'la']);

/** The only genres allowed to REJECT. An artist filed under one of these is reliably not the
 *  act filed under a foreign family. Umbrella genres (Pop, Rock, Alternative, Indie, Folk,
 *  Singer/Songwriter) are absent on purpose: the provider mixes those freely, and a rule that
 *  let any non-overlap reject removed a real artist's only attraction. */
const DISCRIMINATIVE_MARKERS: readonly string[] = [
	'hip-hop',
	'hip hop',
	'rap',
	'jazz',
	'classical',
	'opera',
	'k-pop',
	'j-pop',
	'latin',
	'reggaeton',
	'reggae',
	'country',
	'metal',
	'electronic',
	'dance',
	'edm',
	'house',
	'techno',
];

/** Any token of a group matches any other token of the same group. */
const ALIAS_GROUPS: readonly (readonly string[])[] = [
	['rap', 'hip', 'hop', 'hiphop', 'grime', 'drill'],
	['r&b', 'rnb', 'soul', 'funk'],
	['dance', 'electronic', 'edm', 'house', 'techno', 'dubstep'],
	['latin', 'reggaeton'],
	['folk', 'songwriter', 'singer'],
	['metal', 'hardcore'],
];

/** True when at least one label contains a discriminative marker (substring, lower case). */
export function hasDiscriminativeGenre(genres: readonly string[]): boolean {
	return genres.some((genre) => {
		const lower = genre.toLowerCase();
		return DISCRIMINATIVE_MARKERS.some((marker) => lower.includes(marker));
	});
}

// Splitting on everything but letters and `&` drops single letters: "J-Pop" leaves the token
// `pop`, so it overlaps "Rock/Pop" and can only reject a family without `pop` in it.
function tokensOf(label: string): Set<string> {
	const tokens = new Set<string>();
	for (const raw of label.toLowerCase().split(/[^a-z&]+/)) {
		if (raw.length < 2 || STOP_WORDS.has(raw)) continue;
		tokens.add(raw);
		for (const group of ALIAS_GROUPS) {
			if (group.includes(raw)) for (const alias of group) tokens.add(alias);
		}
	}
	return tokens;
}

function usableLabels(labels: TicketmasterGenreLabels): string[] {
	return (labels ?? []).filter(
		(label): label is string => typeof label === 'string' && label.trim().length > 0,
	);
}

function anyOverlap(a: readonly string[], b: readonly string[]): boolean {
	const tokens = new Set<string>();
	for (const label of a) for (const token of tokensOf(label)) tokens.add(token);
	return b.some((label) => {
		for (const token of tokensOf(label)) if (tokens.has(token)) return true;
		return false;
	});
}

/** Positive overlap: true only when BOTH sides carry labels and share a token. Missing data is
 *  not a match. */
export function genresOverlap(a: TicketmasterGenreLabels, b: TicketmasterGenreLabels): boolean {
	const aa = usableLabels(a);
	const bb = usableLabels(b);
	if (aa.length === 0 || bb.length === 0) return false;
	return anyOverlap(aa, bb);
}

/**
 * The same-name guard: true only when both sides carry labels, the ARTIST side holds at least
 * one discriminative genre, and the two share no token. Missing data never conflicts (unknown
 * is not a mismatch), and an umbrella genre never does (provider noise, not another artist).
 */
export function genresConflict(
	artistGenres: TicketmasterGenreLabels,
	ticketmasterGenres: TicketmasterGenreLabels,
): boolean {
	const artist = usableLabels(artistGenres);
	const theirs = usableLabels(ticketmasterGenres);
	if (artist.length === 0 || theirs.length === 0) return false;
	if (!hasDiscriminativeGenre(artist)) return false;
	return !anyOverlap(artist, theirs);
}
