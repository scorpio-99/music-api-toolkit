import { MusicApiError, type MusicApiErrorOptions } from '../core/internal';

export interface IdentityResponseErrorOptions extends MusicApiErrorOptions {
	/** The host whose answer it was, for a log line. */
	host?: string;
}

/** An answer of a client the bridge composes that arrived but is no statement about what the
 *  bridge asked: a sitelinks read that does not mention the asked item. It is a failure,
 *  never a miss, so it is never cached. */
export class IdentityResponseError extends MusicApiError {
	readonly host?: string;

	constructor(message: string, options?: IdentityResponseErrorOptions) {
		super(message, { provider: 'identity', ...options });
		this.name = 'IdentityResponseError';
		this.host = options?.host;
	}
}
