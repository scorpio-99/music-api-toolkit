import { MusicApiError, sleep } from '../core/index';
import { isMbid } from '../musicbrainz/index';
import { bestClaim, itemIdOf, yearOf, type WikidataEntitySitelinks } from '../wikidata/index';
import type { WikimediaRequestPriority } from '../wikimedia/index';
import { MUSICBRAINZ_ARTIST_ID_PROPERTY, type IdentityContext } from './context';
import type { ArtistLinks } from './types';

/** Pause before the one retry of a failed sitelinks read: long enough to step out of a burst
 *  throttle, short against a person waiting for the result. */
const SITELINKS_RETRY_DELAY_MS = 400;

const INCEPTION_PROPERTY = 'P571';
const WORK_PERIOD_START_PROPERTY = 'P2031';
const COUNTRY_OF_ORIGIN_PROPERTY = 'P495';
const CITIZENSHIP_PROPERTY = 'P27';

/** Everything of `ArtistLinks` an item itself answers. `wikidataQid` is the item that
 *  answered: the target, when the asked id redirects. */
export type EntityDetails = Omit<ArtistLinks, 'matchedBy'> & { wikidataQid: string };

export interface EntityDetailsRead {
	/** `null`: the item does not exist (a definitive answer). */
	details: EntityDetails | null;
	/** `false`: an optional read failed; its field is `null` without being a statement. */
	complete: boolean;
	/** The first failure behind `complete: false`. */
	error?: unknown;
}

/** A P434 value is followed only as a UUID, lower-cased: a value from a response never
 *  reaches a request path or a caller unchecked. */
function mbidOf(value: unknown): string | null {
	return isMbid(value) ? value.toLowerCase() : null;
}

async function readSitelinks(
	context: IdentityContext,
	qid: string,
	priority: WikimediaRequestPriority | undefined,
): Promise<WikidataEntitySitelinks | null> {
	const answers = await context.wikidata.getSitelinks([qid], {
		languages: context.sitelinkLanguages,
		priority,
	});
	const answer = answers[qid];
	// `null` is the statement "no such item". No entry at all is no statement.
	if (answer === undefined) {
		throw new MusicApiError(`identity: the sitelinks read gave no answer for ${qid}`, {
			provider: 'wikidata',
		});
	}
	return answer;
}

/** The sitelinks of one item, asked a second time after a short pause when the first read
 *  fails: they are the one read a result cannot do without. */
export async function readSitelinksWithRetry(
	context: IdentityContext,
	qid: string,
	priority: WikimediaRequestPriority | undefined,
): Promise<WikidataEntitySitelinks | null> {
	try {
		return await readSitelinks(context, qid, priority);
	} catch {
		await sleep(SITELINKS_RETRY_DELAY_MS);
		return readSitelinks(context, qid, priority);
	}
}

/** The artist's country item: P495, and P27 only when P495 gave nothing — an artist is a
 *  group or a person, so the second property is a wasted request in the common case. */
export async function readOriginQid(
	context: IdentityContext,
	qid: string,
	priority: WikimediaRequestPriority | undefined,
): Promise<string | null> {
	const origin = bestClaim(
		await context.wikidata.getClaims(qid, COUNTRY_OF_ORIGIN_PROPERTY, { priority }),
		itemIdOf,
	);
	if (origin !== null) return origin;
	return bestClaim(await context.wikidata.getClaims(qid, CITIZENSHIP_PROPERTY, { priority }), itemIdOf);
}

/** The titles a result carries: the configured languages that exist, in their order, plus
 *  the home edition of `originQid` when the table lists the country and the article exists. */
export function selectTitles(
	context: IdentityContext,
	titles: Readonly<Record<string, string>>,
	originQid: string | null,
): { titles: Record<string, string>; homeLanguage: string | null } {
	const selected: Record<string, string> = {};
	for (const language of context.languages) {
		const title = titles[language];
		if (title !== undefined) selected[language] = title;
	}
	const home = originQid === null ? undefined : context.homeWikiByCountry[originQid];
	const homeTitle = home === undefined ? undefined : titles[home];
	if (home === undefined || homeTitle === undefined) return { titles: selected, homeLanguage: null };
	selected[home] = homeTitle;
	return { titles: selected, homeLanguage: home };
}

/**
 * The full shape for one item, from several SLIM reads (sitelinks, one claims read per
 * property, one label) instead of one full entity read, which cannot be filtered and weighs
 * hundreds of KB for a well-known artist.
 *
 * Only the sitelinks are essential: this rejects when they do not answer. Every other read
 * is optional — its failure leaves the field `null` and the result incomplete, never the
 * whole resolve empty. `withMbid: false` leaves P434 unread (the name match must not carry
 * the item's id).
 */
export async function readEntityDetails(
	context: IdentityContext,
	qid: string,
	priority: WikimediaRequestPriority | undefined,
	withMbid = true,
): Promise<EntityDetailsRead> {
	const sitelinks = await readSitelinksWithRetry(context, qid, priority);
	if (sitelinks === null) return { details: null, complete: true };
	// A redirected (merged) item answers under its target: the claims are read there.
	const item = sitelinks.qid;
	const { wikidata } = context;

	let complete = true;
	let firstError: unknown;
	async function optional<T>(read: () => Promise<T | null>): Promise<T | null> {
		try {
			return await read();
		} catch (error) {
			if (complete) firstError = error;
			complete = false;
			return null;
		}
	}

	async function readMbid(): Promise<string | null> {
		if (!withMbid) return null;
		return bestClaim(
			await wikidata.getClaims(item, MUSICBRAINZ_ARTIST_ID_PROPERTY, { priority }),
			mbidOf,
		);
	}
	async function readActiveSince(): Promise<number | null> {
		const inception = bestClaim(await wikidata.getClaims(item, INCEPTION_PROPERTY, { priority }), yearOf);
		if (inception !== null) return inception;
		return bestClaim(await wikidata.getClaims(item, WORK_PERIOD_START_PROPERTY, { priority }), yearOf);
	}

	const [mbid, activeSince, originQid] = await Promise.all([
		optional(readMbid),
		optional(readActiveSince),
		optional(() => readOriginQid(context, item, priority)),
	]);
	let origin: ArtistLinks['origin'] = null;
	if (originQid !== null) {
		const label = await optional(
			async () =>
				(await wikidata.getLabels([originQid], { languages: context.languages, priority }))[
					originQid
				] ?? null,
		);
		origin = { qid: originQid, label };
	}

	const details: EntityDetails = {
		wikidataQid: item,
		mbid,
		activeSince,
		origin,
		...selectTitles(context, sitelinks.titles, originQid),
	};
	return complete ? { details, complete } : { details, complete, error: firstError };
}
