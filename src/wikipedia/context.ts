import type { Cache, Logger } from '../core/index';
import type { WikimediaClient } from '../wikimedia/index';
import type {
	WikipediaBiographyCleanupRules,
	WikipediaPageviewAccess,
	WikipediaPageviewAgent,
	WikipediaPageviewWindow,
} from './types';

export interface ResolvedBiographyOptions {
	maxChars: number;
	introOnly: boolean;
	minLength: number;
	preferredLength: number;
	minLengthAfterSentenceTrim: number;
	sentenceTerminators: readonly string[];
	cleanup: Readonly<Record<string, WikipediaBiographyCleanupRules>>;
}

export interface ResolvedPageviewDefaults {
	window: WikipediaPageviewWindow;
	access: WikipediaPageviewAccess;
	agent: WikipediaPageviewAgent;
	monthPublishLagDays: number;
	dayPublishLagDays: number;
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
	ttl: { biography: number; biographyMiss: number; pageviewsMonthly: number; pageviewsDaily: number };
	now: () => number;
}
