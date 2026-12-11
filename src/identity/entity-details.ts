import { sleep } from '../core/index';
import { isMusicBrainzId } from '../musicbrainz/index';
import {
	bestWikidataClaim,
	wikidataItemIdOf,
	wikidataYearOf,
	type WikidataEntitySitelinks,
	type WikidataReadOptions,
} from '../wikidata/index';
import { MUSICBRAINZ_ARTIST_ID_PROPERTY, type IdentityContext } from './context';
import { IdentityResponseError } from './errors';
import type { IdentityArtistLinks } from './types';

/** Pause before the one retry of a failed sitelinks read: long enough to step out of a burst
 *  throttle, short against a person waiting for the result. */
const SITELINKS_RETRY_DELAY_MS = 400;

const INCEPTION_PROPERTY = 'P571';
const WORK_PERIOD_START_PROPERTY = 'P2031';
const COUNTRY_OF_ORIGIN_PROPERTY = 'P495';
const CITIZENSHIP_PROPERTY = 'P27';

/** Everything of `IdentityArtistLinks` an item itself answers. `wikidataQid` is the item that
 *  answered: the target, when the asked id redirects. */
type EntityDetails = Omit<IdentityArtistLinks, 'matchedBy'> & { wikidataQid: string };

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
	return isMusicBrainzId(value) ? value.toLowerCase() : null;
}

async function readSitelinks(
	context: IdentityContext,
	qid: string,
	read: WikidataReadOptions,
): Promise<WikidataEntitySitelinks | null> {
	const answers = await context.wikidata.getSitelinks([qid], {
		...read,
		languages: context.sitelinkLanguages,
	});
	const answer = answers[qid];
	// `null` is the statement "no such item". No entry at all is no statement.
	if (answer === undefined) {
		throw new IdentityResponseError(`identity: the sitelinks read gave no answer for ${qid}`, {
			host: 'www.wikidata.org',
		});
	}
	return answer;
}

/** The sitelinks of one item, asked a second time after a short pause when the first read
 *  fails: they are the one read a result cannot do without. */
async function readSitelinksWithRetry(
	context: IdentityContext,
	qid: string,
	read: WikidataReadOptions,
): Promise<WikidataEntitySitelinks | null> {
	try {
		return await readSitelinks(context, qid, read);
	} catch {
		await sleep(SITELINKS_RETRY_DELAY_MS);
		return readSitelinks(context, qid, read);
	}
}

/** The artist's country item: P495, and P27 only when P495 gave nothing — an artist is a
 *  group or a person, so the second property is a wasted request in the common case. */
export async function readOriginQid(
	context: IdentityContext,
	qid: string,
	read: WikidataReadOptions,
): Promise<string | null> {
	const origin = bestWikidataClaim(
		await context.wikidata.getClaims(qid, COUNTRY_OF_ORIGIN_PROPERTY, read),
		wikidataItemIdOf,
	);
	if (origin !== null) return origin;
	return bestWikidataClaim(
		await context.wikidata.getClaims(qid, CITIZENSHIP_PROPERTY, read),
		wikidataItemIdOf,
	);
}

/** The titles a result carries: the configured editions that exist, in their order, plus the
 *  home edition of `originQid` when the table lists the country and the article exists. Keyed
 *  by edition SUBDOMAIN, the key the wikidata client answers with (`be-tarask` for the
 *  `be_x_oldwiki` sitelink): `context.languages` and the table hold subdomains already, so a
 *  configured `be-x-old` or `nb` selects `be-tarask` / `no`. */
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
	read: WikidataReadOptions,
	withMbid = true,
): Promise<EntityDetailsRead> {
	const { wikidata } = context;

	interface ClaimsRead {
		mbid: string | null;
		activeSince: number | null;
		originQid: string | null;
		complete: boolean;
		error?: unknown;
	}
	// Never rejects: a failed property read leaves its field `null` and the read incomplete.
	async function readClaims(item: string): Promise<ClaimsRead> {
		let claimsComplete = true;
		let firstError: unknown;
		async function optional<T>(run: () => Promise<T | null>): Promise<T | null> {
			try {
				return await run();
			} catch (error) {
				if (claimsComplete) firstError = error;
				claimsComplete = false;
				return null;
			}
		}
		async function readMbid(): Promise<string | null> {
			if (!withMbid) return null;
			return bestWikidataClaim(
				await wikidata.getClaims(item, MUSICBRAINZ_ARTIST_ID_PROPERTY, read),
				mbidOf,
			);
		}
		async function readActiveSince(): Promise<number | null> {
			const inception = bestWikidataClaim(
				await wikidata.getClaims(item, INCEPTION_PROPERTY, read),
				wikidataYearOf,
			);
			if (inception !== null) return inception;
			return bestWikidataClaim(
				await wikidata.getClaims(item, WORK_PERIOD_START_PROPERTY, read),
				wikidataYearOf,
			);
		}
		const [mbid, activeSince, originQid] = await Promise.all([
			optional(readMbid),
			optional(readActiveSince),
			optional(() => readOriginQid(context, item, read)),
		]);
		return claimsComplete
			? { mbid, activeSince, originQid, complete: true }
			: { mbid, activeSince, originQid, complete: false, error: firstError };
	}

	// The claims are asked under the id as given WHILE the sitelinks are read: the titles a
	// caller waits for arrive one round earlier than after a sitelinks-then-claims sequence.
	const claimsAsAsked = readClaims(qid);
	const sitelinks = await readSitelinksWithRetry(context, qid, read);
	if (sitelinks === null) {
		await claimsAsAsked;
		return { details: null, complete: true };
	}
	// A redirected (merged) item answers under its target: the claims are read there again.
	const item = sitelinks.qid;
	const claims = item === qid ? await claimsAsAsked : await claimsAsAsked.then(() => readClaims(item));
	const { mbid, activeSince, originQid } = claims;
	let complete = claims.complete;
	let firstError = claims.error;

	let origin: IdentityArtistLinks['origin'] = null;
	if (originQid !== null) {
		let label: string | null = null;
		try {
			label =
				(await wikidata.getLabels([originQid], { ...read, languages: context.labelLanguages }))[
					originQid
				] ?? null;
		} catch (error) {
			if (complete) firstError = error;
			complete = false;
		}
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
