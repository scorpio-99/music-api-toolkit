import { MusicApiError, type MusicApiErrorOptions } from '../core/index';

export interface WikimediaApiErrorOptions extends MusicApiErrorOptions {
	code: string;
	host: string;
}

/** An Action API `error` body. The API reports a failed or refused read under HTTP 200, so no
 *  status tells it apart from an answer; it says nothing about the page or item asked for and
 *  must never be read as "has none". `code` is the API's own (`no-such-entity`,
 *  `cirrussearch-too-busy-error`, …). */
export class WikimediaApiError extends MusicApiError {
	readonly code: string;
	readonly host: string;

	constructor(message: string, options: WikimediaApiErrorOptions) {
		super(message, options);
		this.name = 'WikimediaApiError';
		this.code = options.code;
		this.host = options.host;
	}
}
