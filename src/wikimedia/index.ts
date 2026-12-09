// The `wikimedia` module: the one request gate and client shared by every Wikimedia host.
export { createWikimediaClient } from './client';
export { WikimediaApiError, type WikimediaApiErrorOptions } from './errors';
export type {
	WikimediaClient,
	WikimediaClientConfig,
	WikimediaLimits,
	WikimediaRequestOptions,
	WikimediaRequestPriority,
} from './types';
