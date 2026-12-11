import {
	ParseError,
	createQueueTicket,
	isQueueTicket,
	queueBound,
	type Cache,
	type Logger,
	type StaleAnswerEvent,
	type StaleOnError,
} from '../core/internal';
import type { WikimediaClient, WikimediaReadOptions } from '../wikimedia/index';
import type {
	WikipediaBiographyCleanupRules,
	WikipediaPageviewAccess,
	WikipediaPageviewAgent,
	WikipediaPageviewWindow,
	WikipediaReadOptions,
} from './types';

/** The module's short name on its errors and stale events. */
export const WIKIPEDIA_PROVIDER = 'wikipedia';

/** An ok answer that is not the document the read promises (a body without the page entry, a
 *  pageview body without its item list): a failure, never a miss, so it is never cached. `url`
 *  is the request's URL or the endpoint's. */
export function malformedAnswer(message: string, url: string): ParseError {
	return new ParseError(`${WIKIPEDIA_PROVIDER}: ${message}`, { provider: WIKIPEDIA_PROVIDER, url });
}

interface ResolvedBiographyOptions {
	maxChars: number;
	introOnly: boolean;
	minLength: number;
	preferredLength: number;
	minLengthAfterSentenceTrim: number;
	sentenceTerminators: readonly string[];
	closingMarks: readonly string[];
	cleanup: Readonly<Record<string, WikipediaBiographyCleanupRules>>;
}

interface ResolvedPageviewDefaults {
	window: WikipediaPageviewWindow;
	access: WikipediaPageviewAccess;
	agent: WikipediaPageviewAgent;
	monthPublishLagDays: number;
	dayPublishLagDays: number;
	totalStore: 'series' | 'total';
}

/** The cache lifetimes with their defaults applied; `0`: fetched, never stored. */
interface ResolvedTtl {
	biographyMs: number;
	biographyMissMs: number;
	pageviewsMonthlyMs: number;
	pageviewsDailyMs: number;
	maxStaleMs: number;
}

/** What of a call's options every request of the call carries. */
export interface WikipediaCallRead {
	refresh: boolean;
	/** The options of each Wikimedia request: the call's priority, its ONE ticket and its
	 *  queue bound. */
	request: WikimediaReadOptions;
}

function invalidArgument(message: string): never {
	throw new RangeError(`${WIKIPEDIA_PROVIDER}: ${message}`);
}

/**
 * Taken once per public call, before anything is queued: one ticket for the whole call (the
 * caller's, else a new one), so a call that reads its editions one after the other keeps its
 * place in the queue for each of them instead of going to the back behind calls that started
 * after it. A wrong ticket or bound throws here, also for a call the cache would answer.
 */
export function callReadOf(options: WikipediaReadOptions | undefined): WikipediaCallRead {
	const ticket = options?.ticket;
	if (ticket !== undefined && !isQueueTicket(ticket)) {
		throw new TypeError('wikipedia: `ticket` must be a ticket from `createQueueTicket`.');
	}
	const maxQueueMs = options?.maxQueueMs;
	const request: WikimediaReadOptions = {
		priority: options?.priority,
		ticket: ticket ?? createQueueTicket(),
	};
	if (maxQueueMs !== undefined) request.maxQueueMs = queueBound(invalidArgument, 'maxQueueMs', maxQueueMs);
	return { refresh: options?.refresh === true, request };
}

/** What every reader of one client works with. All state of a client lives here and in the
 *  objects it points to; two clients share nothing unless they were handed the same cache. */
export interface WikipediaContext {
	wikimedia: WikimediaClient;
	cache: Cache;
	logger: Logger;
	languages: readonly string[];
	biography: ResolvedBiographyOptions;
	pageviews: ResolvedPageviewDefaults;
	ttl: ResolvedTtl;
	staleOnError: StaleOnError;
	onStale: ((event: StaleAnswerEvent) => unknown) | undefined;
	now: () => number;
}
