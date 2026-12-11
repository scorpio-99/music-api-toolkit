import { MusicApiError, brandError, hasErrorBrand, type MusicApiErrorOptions } from '../core/internal';

export interface WikimediaApiErrorOptions extends MusicApiErrorOptions {
	/** The Action API's error code (`no-such-entity`, `cirrussearch-too-busy-error`, …). */
	code: string;
	/** The host that answered (`www.wikidata.org`, `en.wikipedia.org`, …). */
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
		brandError(this, 'WikimediaApiError');
		this.code = options.code;
		this.host = options.host;
	}
}

/** A `WikimediaApiError`, from either copy of the package (see core's `isMusicApiError`); with
 *  `code`, only one that carries that Action API code. */
export function isWikimediaApiError(value: unknown, code?: string): value is WikimediaApiError {
	return (
		hasErrorBrand(value, 'WikimediaApiError') &&
		(code === undefined || (value as WikimediaApiError).code === code)
	);
}
