// The `wikimedia` module: the one request gate and client shared by every Wikimedia host
// (wikidata.org, wikipedia.org, wikimedia.org). It sends, paces and classifies; `wikidata` and
// `wikipedia` read through it. Depends on `core` only. Every exported name is unique
// package-wide (the root entry re-exports all modules).
export { createWikimediaClient } from './client';
export { WikimediaApiError, type WikimediaApiErrorOptions } from './errors';
export type {
	WikimediaClient,
	WikimediaClientConfig,
	WikimediaLimits,
	WikimediaReadOptions,
	WikimediaRequestPriority,
	WikimediaRetryConfig,
} from './types';
