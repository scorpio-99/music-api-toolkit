import { MusicApiError, type MusicApiErrorOptions } from '../core/index';

/** An answer that arrived but is no statement about what was asked: a search that was cut
 *  short, an entity read that does not mention the asked item, a body without the expected
 *  list. It is a failure, never a miss, so it is never cached. */
export class WikidataResponseError extends MusicApiError {
	constructor(message: string, options?: MusicApiErrorOptions) {
		super(message, { provider: 'wikidata', ...options });
		this.name = 'WikidataResponseError';
	}
}
