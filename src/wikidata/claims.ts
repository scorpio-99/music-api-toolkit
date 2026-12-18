import { isWikimediaApiError } from '../wikimedia/index';
import { WIKIDATA_HOST, cachedRead, malformedAnswer, requestOptions, type WikidataContext } from './context';
import { assertProperty, assertQid, isWikidataQid } from './ids';
import { claimsKey } from './keys';
import type { WikidataClaim, WikidataReadOptions } from './types';

/** Per Wikibase documentation: what `wbgetclaims` answers for an item that does not exist. */
const NO_SUCH_ENTITY = 'no-such-entity';

interface RawStatement {
	rank?: unknown;
	mainsnak?: { datavalue?: { value?: unknown } | null } | null;
}

/** The usable statements of a raw list: deprecated ones and ones without a value dropped,
 *  preferred rank first, the order inside a rank kept. */
function rankedClaims(statements: unknown): WikidataClaim[] {
	if (!Array.isArray(statements)) return [];
	const preferred: WikidataClaim[] = [];
	const normal: WikidataClaim[] = [];
	for (const statement of statements as (RawStatement | null)[]) {
		if (typeof statement !== 'object' || statement === null) continue;
		if (statement.rank === 'deprecated') continue;
		const value = statement.mainsnak?.datavalue?.value;
		if (value === undefined || value === null) continue;
		if (statement.rank === 'preferred') preferred.push({ rank: 'preferred', value });
		else normal.push({ rank: 'normal', value });
	}
	return [...preferred, ...normal];
}

/**
 * The value of the best-ranked statement that `read` accepts. `preferred` is Wikidata's own
 * "current / main value" mark, so it wins over `normal` wherever it stands in the list — a
 * group's item can carry a member's id as a second, normal statement. Within a rank the
 * first usable value wins; a value `read` rejects is skipped, a preferred one included.
 * `null` when none is usable.
 */
export function bestWikidataClaim<T>(
	claims: readonly WikidataClaim[],
	read: (value: unknown) => T | null,
): T | null {
	let fallback: T | null = null;
	for (const claim of claims) {
		// `getClaims` never returns one, but a caller may hand over its own list.
		if ((claim.rank as string) === 'deprecated') continue;
		const value = read(claim.value);
		if (value === null || value === undefined) continue;
		if (claim.rank === 'preferred') return value;
		fallback ??= value;
	}
	return fallback;
}

/** `{ id: 'Q1000001' }` → `'Q1000001'`; `null` for anything else. */
export function wikidataItemIdOf(value: unknown): string | null {
	const id = (value as { id?: unknown } | null | undefined)?.id;
	return isWikidataQid(id) ? id : null;
}

/** Wikibase's `precision` of a date known to the year; 8 is a decade, 7 a century, and higher
 *  numbers are finer. */
const YEAR_PRECISION = 9;

/** `{ time: '+1998-04-04T00:00:00Z', precision: 11 }` → `1998`: the digits between the sign and
 *  the first `-`, negative for a year before the common era. `null` for a date known only to the
 *  decade, the century or coarser, whose digits name some year inside that span, and for
 *  anything else. A value without a `precision` is read as a known year. */
export function wikidataYearOf(value: unknown): number | null {
	const { time, precision } = (value ?? {}) as { time?: unknown; precision?: unknown };
	if (typeof time !== 'string') return null;
	if (typeof precision === 'number' && precision < YEAR_PRECISION) return null;
	const match = /^([+-]?)(\d{4,})-/.exec(time);
	if (match === null) return null;
	const year = Number(match[2]);
	return match[1] === '-' ? -year : year;
}

/** A non-empty string value (external ids), else `null`. */
export function wikidataStringOf(value: unknown): string | null {
	return typeof value === 'string' && value !== '' ? value : null;
}

export async function getClaims(
	context: WikidataContext,
	qid: string,
	property: string,
	options?: WikidataReadOptions,
): Promise<readonly WikidataClaim[]> {
	assertQid(qid);
	assertProperty(property);
	return cachedRead<readonly WikidataClaim[]>(
		context,
		'claims',
		claimsKey(qid, property),
		async () => {
			let data: unknown;
			try {
				// `props=` (empty) leaves the references out: only the main values are read.
				data = await context.wikimedia.action<unknown>(
					WIKIDATA_HOST,
					{ action: 'wbgetclaims', entity: qid, property, props: '' },
					requestOptions(options),
				);
			} catch (error) {
				// The one error body that IS a statement about the item: it does not exist.
				if (isWikimediaApiError(error, NO_SUCH_ENTITY)) return [];
				throw error;
			}
			const claims = (data as { claims?: unknown } | null)?.claims;
			if (typeof claims !== 'object' || claims === null) {
				throw malformedAnswer(`the claims answer for ${qid} carries no claims`);
			}
			return rankedClaims((claims as Record<string, unknown>)[property]);
		},
		options,
	);
}
