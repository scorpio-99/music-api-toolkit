import { MusicApiError, type MusicApiErrorOptions } from '../core/internal';

/** The module's short name on its errors. */
export const WIKIPEDIA_PROVIDER = 'wikipedia';

/** An answer that arrived but is no statement about the article asked for: a body without the
 *  expected page entry, a pageview body without its item list. It is a failure, never a miss,
 *  so it is never cached. */
export class WikipediaResponseError extends MusicApiError {
	constructor(message: string, options?: MusicApiErrorOptions) {
		super(message, { provider: WIKIPEDIA_PROVIDER, ...options });
		this.name = 'WikipediaResponseError';
	}
}
