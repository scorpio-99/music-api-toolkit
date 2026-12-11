import { patternMatches } from '../core/internal';

/**
 * Words a tribute or cover act carries in its name: English and French billing habits
 * ("tribute", "hommage", "cover band", "the music of", "celebrating", "in the style of",
 * "… Experience"), a starting selection, not a complete list. A billing in another language
 * is not recognised; pass `tributePattern` (client config, or the last argument of the
 * matcher functions) to extend or replace it. "Experience" is in on purpose: an attraction is
 * an act, not a tour, and an act billed "<artist> Experience" is a tribute far more often
 * than the artist; a missed resolve falls back to the guarded keyword search, a wrong one
 * delivers another act's tour.
 */
export const TICKETMASTER_TRIBUTE_PATTERN =
	/\b(?:tribut\w*|hommage|homage|cover\s?band|the music of|celebrating|celebration of|salute to|in the style of|experience)\b/i;

/** A tribute or cover act of `artistName`: its name carries a tribute marker and the asking
 *  artist's own name does not (an act really named "… Experience" still resolves to itself).
 *  `pattern` defaults to `TICKETMASTER_TRIBUTE_PATTERN`; `null` recognises no tribute act. */
export function isTicketmasterTributeAct(
	attractionName: string,
	artistName: string,
	pattern: RegExp | null = TICKETMASTER_TRIBUTE_PATTERN,
): boolean {
	if (pattern === null) return false;
	return patternMatches(pattern, attractionName) && !patternMatches(pattern, artistName);
}
