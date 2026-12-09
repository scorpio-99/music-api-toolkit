import type { Cache, Logger, StaleAnswerEvent, StaleOnError } from '../core/index';
import type { WikimediaClient } from '../wikimedia/index';
import type {
	WikipediaBiographyCleanupRules,
	WikipediaPageviewAccess,
	WikipediaPageviewAgent,
	WikipediaPageviewWindow,
	WikipediaTtlConfig,
} from './types';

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

/** What every reader of one client works with. All state of a client lives here and in the
 *  objects it points to; two clients share nothing unless they were handed the same cache. */
export interface WikipediaContext {
	wikimedia: WikimediaClient;
	cache: Cache;
	logger: Logger;
	languages: readonly string[];
	biography: ResolvedBiographyOptions;
	pageviews: ResolvedPageviewDefaults;
	ttl: WikipediaTtlConfig;
	staleOnError: StaleOnError;
	onStale: ((event: StaleAnswerEvent) => unknown) | undefined;
	now: () => number;
}
