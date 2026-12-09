import { ConfigError, resolveCache, safeLogger } from '../core/index';
import { wikipediaEditionSubdomain } from '../wikidata/index';
import { editionOf } from './article';
import { getBiography } from './biography';
import type { WikipediaContext } from './context';
import { WIKIPEDIA_PROVIDER } from './errors';
import { DEFAULT_MIN_LENGTH_AFTER_SENTENCE_TRIM, DEFAULT_SENTENCE_TERMINATORS } from './extract-cleanup';
import {
	DEFAULT_DAY_PUBLISH_LAG_DAYS,
	DEFAULT_MONTH_PUBLISH_LAG_DAYS,
	resolveWikipediaPageviewWindow,
} from './pageview-window';
import { assertAccess, assertAgent, getPageviewSpike, getPageviewTotal, getPageviews } from './pageviews';
import type { WikipediaBiographyCleanupRules, WikipediaClient, WikipediaClientConfig } from './types';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LANGUAGES: readonly string[] = ['en'];
/** The largest `exchars` the extract API takes, per MediaWiki documentation. */
const DEFAULT_MAX_CHARS = 1200;

function fail(message: string): never {
	throw new ConfigError(`wikipedia: ${message}`, { provider: WIKIPEDIA_PROVIDER });
}

function positive(name: string, value: number): number {
	if (!Number.isFinite(value) || value <= 0) {
		fail(`\`${name}\` must be a positive number, got ${String(value)}.`);
	}
	return value;
}

function nonNegative(name: string, value: number): number {
	if (!Number.isFinite(value) || value < 0) {
		fail(`\`${name}\` must be a non-negative number, got ${String(value)}.`);
	}
	return value;
}

/** Runs a check that throws `TypeError`/`RangeError` for call arguments and reports it as the
 *  configuration error it is at construction. */
function configured<T>(name: string, check: () => T): T {
	try {
		return check();
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new ConfigError(`wikipedia: \`${name}\`: ${reason.replace(/^wikipedia: /, '')}`, {
			provider: WIKIPEDIA_PROVIDER,
			cause: error,
		});
	}
}

/** The clean-up rules keyed the way articles are: by edition subdomain, so rules written under
 *  `nb` or `be-x-old` apply to the edition those codes name. The subdomain's own entry wins. */
function cleanupByEdition(
	cleanup: Readonly<Record<string, WikipediaBiographyCleanupRules>> | undefined,
): Readonly<Record<string, WikipediaBiographyCleanupRules>> {
	const byEdition: Record<string, WikipediaBiographyCleanupRules> = {};
	if (typeof cleanup !== 'object' || cleanup === null) return byEdition;
	const keys = Object.keys(cleanup);
	for (const key of keys) {
		const edition = wikipediaEditionSubdomain(key);
		if (edition !== key && keys.includes(edition)) continue;
		byEdition[edition] = cleanup[key] as WikipediaBiographyCleanupRules;
	}
	return byEdition;
}

/**
 * Biography extracts and pageviews over one shared Wikimedia client. The module never
 * searches by name: every call takes article titles the caller already holds, normally
 * Wikidata sitelinks. All state lives in the returned client.
 */
export function createWikipediaClient(config: WikipediaClientConfig): WikipediaClient {
	const wikimedia = config?.wikimedia;
	if (typeof wikimedia?.action !== 'function' || typeof wikimedia?.getJson !== 'function') {
		fail('`wikimedia` is required: pass the client from `createWikimediaClient`.');
	}

	const configuredLanguages = config.languages ?? DEFAULT_LANGUAGES;
	if (!Array.isArray(configuredLanguages) || configuredLanguages.length === 0) {
		fail('`languages` must be an array that names at least one language.');
	}
	// By subdomain, without repeats: `nb` and `no` are one edition, read once.
	const languages = [
		...new Set(
			(configuredLanguages as readonly string[]).map((lang) =>
				configured('languages', () => editionOf(lang)),
			),
		),
	];

	const biography = config.biography ?? {};
	const maxChars = biography.maxChars ?? DEFAULT_MAX_CHARS;
	if (!Number.isInteger(maxChars) || maxChars < 1) {
		fail(`\`biography.maxChars\` must be a whole number of at least 1, got ${String(maxChars)}.`);
	}
	const sentenceTerminators = [...(biography.sentenceTerminators ?? DEFAULT_SENTENCE_TERMINATORS)];
	if (sentenceTerminators.some((terminator) => typeof terminator !== 'string' || terminator === '')) {
		fail('`biography.sentenceTerminators` must be non-empty strings.');
	}

	const pageviews = config.pageviews ?? {};
	const window = pageviews.window ?? { kind: 'all-time' };
	const monthPublishLagDays = nonNegative(
		'pageviews.monthPublishLagDays',
		pageviews.monthPublishLagDays ?? DEFAULT_MONTH_PUBLISH_LAG_DAYS,
	);
	const dayPublishLagDays = nonNegative(
		'pageviews.dayPublishLagDays',
		pageviews.dayPublishLagDays ?? DEFAULT_DAY_PUBLISH_LAG_DAYS,
	);
	const now = config.now ?? Date.now;
	if (typeof now !== 'function') fail('`now` must be a function returning epoch milliseconds.');
	// A malformed default window would otherwise fail on every later call.
	if (window.kind !== 'all-time') {
		configured('pageviews.window', () => resolveWikipediaPageviewWindow(window, Date.UTC(2020, 0, 15)));
	}

	const biographyTtlMs = positive('ttl.biographyMs', config.ttl?.biographyMs ?? 7 * DAY_MS);
	const context: WikipediaContext = {
		wikimedia,
		cache: resolveCache(config.cache),
		logger: safeLogger(config.logger),
		languages,
		biography: {
			maxChars,
			introOnly: biography.introOnly === true,
			minLength: nonNegative('biography.minLength', biography.minLength ?? 40),
			preferredLength: nonNegative('biography.preferredLength', biography.preferredLength ?? 120),
			minLengthAfterSentenceTrim: nonNegative(
				'biography.minLengthAfterSentenceTrim',
				biography.minLengthAfterSentenceTrim ?? DEFAULT_MIN_LENGTH_AFTER_SENTENCE_TRIM,
			),
			sentenceTerminators,
			cleanup: cleanupByEdition(biography.cleanup),
		},
		pageviews: {
			window,
			access: configured('pageviews.access', () => assertAccess(pageviews.access ?? 'all-access')),
			agent: configured('pageviews.agent', () => assertAgent(pageviews.agent ?? 'user')),
			monthPublishLagDays,
			dayPublishLagDays,
		},
		ttl: {
			biographyMs: biographyTtlMs,
			biographyMissMs: positive('ttl.biographyMissMs', config.ttl?.biographyMissMs ?? biographyTtlMs),
			pageviewsMonthlyMs: positive(
				'ttl.pageviewsMonthlyMs',
				config.ttl?.pageviewsMonthlyMs ?? 7 * DAY_MS,
			),
			pageviewsDailyMs: positive('ttl.pageviewsDailyMs', config.ttl?.pageviewsDailyMs ?? DAY_MS),
		},
		now,
	};

	return {
		getBiography: (request, options) => getBiography(context, request, options),
		getPageviews: (article, options) => getPageviews(context, article, options),
		getPageviewTotal: (articles, options) => getPageviewTotal(context, articles, options),
		getPageviewSpike: (articles, options) => getPageviewSpike(context, articles, options),
	};
}
