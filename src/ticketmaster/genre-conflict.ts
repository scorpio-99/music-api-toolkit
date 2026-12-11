import { foldName, optionalObject, wordIndexOf } from '../core/internal';
import { argumentFailure } from './arguments';
import type { TicketmasterGenreLabels } from './model';

/**
 * The word lists of the same-name guard (`ticketmasterGenresConflict`). A field left out keeps
 * the default list of `TICKETMASTER_DEFAULT_GENRE_RULES`; a field given REPLACES it (spread the
 * default to extend it).
 *
 * THE DEFAULTS ARE ENGLISH GENRE NAMES. The guard compares an artist's genres, from whatever
 * catalog the caller uses, with the genre and sub-genre of a Ticketmaster classification, which
 * the Discovery API writes in English ("Hip-Hop/Rap", "Country"). With artist genres in another
 * language ("Klassik", "Música clásica") no default marker is found and no token is shared, so
 * the guard has no signal: it never rejects, and a namesake's attraction passes.
 *
 * A caller with localised genre names does one of two things:
 * - asks its catalog for English names (Apple Music: `language: 'en-GB'`), or
 * - passes `genreRules` that add the localised names: each one as a `discriminativeMarkers`
 *   entry where it names a family that may reject, and an `aliasGroups` group that puts the
 *   localised word next to the English one (`['klassik', 'classical']`), so the two sides
 *   still share a token.
 *
 * Labels are compared after `foldName` (lower case, diacritics removed) and split into words
 * of letters, so an entry written with diacritics or capitals matches the same way. The default
 * lists are a starting selection, not a complete taxonomy: extend them for the genres your
 * catalog uses.
 */
export interface TicketmasterGenreRules {
	/** The only genres allowed to REJECT: words looked for in an artist label (as whole words:
	 *  `rap` is found in "Hip-Hop/Rap", not in "Music Therapy"). An artist
	 *  filed under one of these is reliably not the act filed under a foreign family. Umbrella
	 *  genres (Pop, Rock, Alternative, Indie, Folk, Singer/Songwriter) are absent from the
	 *  default on purpose: the provider mixes those freely, and a rule that let any non-overlap
	 *  reject removed a real artist's only attraction. */
	discriminativeMarkers?: readonly string[] | undefined;
	/** Families that are split differently per provider: any word of a group matches any other
	 *  word of the same group. */
	aliasGroups?: readonly (readonly string[])[] | undefined;
	/** Words that say nothing about a genre and never count as shared. */
	stopWords?: readonly string[] | undefined;
}

/** The default `genreRules`: English genre names, a starting selection (see
 *  `TicketmasterGenreRules` for what a caller with localised names must do). */
export const TICKETMASTER_DEFAULT_GENRE_RULES: {
	readonly discriminativeMarkers: readonly string[];
	readonly aliasGroups: readonly (readonly string[])[];
	readonly stopWords: readonly string[];
} = Object.freeze({
	discriminativeMarkers: Object.freeze([
		'hip-hop',
		'hip hop',
		'hiphop',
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
	]),
	aliasGroups: Object.freeze([
		Object.freeze(['rap', 'hip', 'hop', 'hiphop', 'grime', 'drill']),
		Object.freeze(['r&b', 'rnb', 'soul', 'funk']),
		Object.freeze(['dance', 'electronic', 'edm', 'house', 'techno', 'dubstep']),
		Object.freeze(['latin', 'reggaeton']),
		Object.freeze(['folk', 'songwriter', 'singer']),
		Object.freeze(['metal', 'hardcore']),
	]),
	stopWords: Object.freeze(['music', 'and', 'the', 'a', 'de', 'la']),
});

/** The rules in the form the comparison reads: every word folded. The client resolves its
 *  `genreRules` once into this form. */
export interface ResolvedGenreRules {
	markers: readonly string[];
	aliasGroups: readonly ReadonlySet<string>[];
	stopWords: ReadonlySet<string>;
}

function folded(words: readonly string[]): string[] {
	return words.map(foldName).filter((word) => word !== '');
}

/** Fills the fields a caller left out with the defaults and folds every word. */
export function resolveGenreRules(rules?: TicketmasterGenreRules): ResolvedGenreRules {
	const defaults = TICKETMASTER_DEFAULT_GENRE_RULES;
	return {
		markers: folded(rules?.discriminativeMarkers ?? defaults.discriminativeMarkers),
		aliasGroups: (rules?.aliasGroups ?? defaults.aliasGroups).map((group) => new Set(folded(group))),
		stopWords: new Set(folded(rules?.stopWords ?? defaults.stopWords)),
	};
}

const DEFAULT_RULES = resolveGenreRules();

/** The fields of `TicketmasterGenreRules`. */
export const GENRE_RULE_FIELDS: readonly string[] = ['discriminativeMarkers', 'aliasGroups', 'stopWords'];

/** What the module's own helpers accept: the caller's lists, or the form the client resolved
 *  once. */
export type GenreRulesInput = TicketmasterGenreRules | ResolvedGenreRules | undefined;

/** The resolved form of `rules`. */
export function genreRulesOf(rules: GenreRulesInput): ResolvedGenreRules {
	if (rules === undefined) return DEFAULT_RULES;
	return 'markers' in rules ? rules : resolveGenreRules(rules);
}

/** True when at least one label holds a discriminative marker as whole words, after the fold:
 *  "Hip-Hop/Rap" holds `rap`, "Music Therapy" and "Trap" do not (see `wordIndexOf` for
 *  scripts written without spaces, where any position is a word edge). */
export function hasTicketmasterDiscriminativeGenre(
	genres: readonly string[],
	rules?: GenreRulesInput,
): boolean {
	const { markers } = genreRulesOf(rules);
	return genres.some((genre) => {
		if (typeof genre !== 'string') return false;
		const label = foldName(genre);
		return markers.some((marker) => wordIndexOf(label, marker) !== -1);
	});
}

/** Everything that separates two words: ASCII other than `a-z` and `&`, and the punctuation
 *  and symbol blocks U+2000–U+2BFF. Written as ranges because `\p{L}` is not available on
 *  every runtime the library targets; letters of other scripts stay inside a word. */
const WORD_BREAK = /[^a-z&À-῿Ⰰ-￿]+/;

// Single letters are dropped: "J-Pop" leaves the token `pop`, so it overlaps "Rock/Pop" and
// can only reject a family without `pop` in it.
function tokensOf(label: string, rules: ResolvedGenreRules): Set<string> {
	const tokens = new Set<string>();
	for (const raw of foldName(label).split(WORD_BREAK)) {
		if (raw.length < 2 || rules.stopWords.has(raw)) continue;
		tokens.add(raw);
		for (const group of rules.aliasGroups) {
			if (group.has(raw)) for (const alias of group) tokens.add(alias);
		}
	}
	return tokens;
}

function usableLabels(labels: TicketmasterGenreLabels): string[] {
	return (labels ?? []).filter(
		(label): label is string => typeof label === 'string' && label.trim().length > 0,
	);
}

function anyOverlap(a: readonly string[], b: readonly string[], rules: ResolvedGenreRules): boolean {
	const tokens = new Set<string>();
	for (const label of a) for (const token of tokensOf(label, rules)) tokens.add(token);
	return b.some((label) => {
		for (const token of tokensOf(label, rules)) if (tokens.has(token)) return true;
		return false;
	});
}

/** Positive overlap: true only when BOTH sides carry labels and share a token. Missing data is
 *  not a match. `rules` default to `TICKETMASTER_DEFAULT_GENRE_RULES` (English names). */
export function ticketmasterGenresOverlap(
	a: TicketmasterGenreLabels,
	b: TicketmasterGenreLabels,
	rules?: GenreRulesInput,
): boolean {
	const aa = usableLabels(a);
	const bb = usableLabels(b);
	if (aa.length === 0 || bb.length === 0) return false;
	return anyOverlap(aa, bb, genreRulesOf(rules));
}

/** `ticketmasterGenresConflict` under rules of either form. */
export function genresConflict(
	artistGenres: TicketmasterGenreLabels,
	ticketmasterGenres: TicketmasterGenreLabels,
	rules: GenreRulesInput,
): boolean {
	const resolved = genreRulesOf(rules);
	const artist = usableLabels(artistGenres);
	const theirs = usableLabels(ticketmasterGenres);
	if (artist.length === 0 || theirs.length === 0) return false;
	if (!hasTicketmasterDiscriminativeGenre(artist, resolved)) return false;
	return !anyOverlap(artist, theirs, resolved);
}

/**
 * The same-name guard: true only when both sides carry labels, the ARTIST side holds at least
 * one discriminative genre, and the two share no token. Missing data never conflicts (unknown
 * is not a mismatch), and an umbrella genre never does (provider noise, not another artist).
 *
 * `rules` default to `TICKETMASTER_DEFAULT_GENRE_RULES`, which are English genre names: with
 * artist genres in another language the answer is always `false` unless the rules name them
 * (see `TicketmasterGenreRules`).
 */
export function ticketmasterGenresConflict(
	artistGenres: TicketmasterGenreLabels,
	ticketmasterGenres: TicketmasterGenreLabels,
	rules?: TicketmasterGenreRules,
): boolean {
	return genresConflict(
		artistGenres,
		ticketmasterGenres,
		optionalObject(argumentFailure, 'rules', rules, GENRE_RULE_FIELDS),
	);
}
