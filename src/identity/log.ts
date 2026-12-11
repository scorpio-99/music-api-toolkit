import { errorMessage } from '../core/internal';
import type { IdentityContext } from './context';

const URL_HOST_PATTERN = /^https?:\/\/([^/?#]+)/i;
const HOST_BY_PROVIDER: Readonly<Record<string, string>> = {
	musicbrainz: 'musicbrainz.org',
	wikidata: 'www.wikidata.org',
};

/** The host a failure belongs to, so a log tells a throttled Wikidata from a hanging
 *  MusicBrainz. */
export function hostOfError(error: unknown): string {
	const fields = (typeof error === 'object' && error !== null ? error : {}) as {
		host?: unknown;
		url?: unknown;
		provider?: unknown;
	};
	if (typeof fields.host === 'string' && fields.host !== '') return fields.host;
	if (typeof fields.url === 'string') {
		const host = URL_HOST_PATTERN.exec(fields.url)?.[1];
		if (host !== undefined) return host;
	}
	if (typeof fields.provider === 'string') {
		// Own entries only: a provider named "constructor" must not read the prototype.
		return Object.prototype.hasOwnProperty.call(HOST_BY_PROVIDER, fields.provider)
			? (HOST_BY_PROVIDER[fields.provider] as string)
			: fields.provider;
	}
	return 'an unknown host';
}

/** One warning per failed read, naming what failed, for whom and at which host. */
export function warnFailure(context: IdentityContext, what: string, subject: string, error: unknown): void {
	const host = hostOfError(error);
	context.logger.warn(
		`identity: ${what} for ${subject} got no answer from ${host}: ${errorMessage(error)}`,
		{
			subject,
			host,
			error,
		},
	);
}

/** A failure that is a mistake in the code (a caller's, an injected client's or this
 *  package's), not a provider answer: it surfaces instead of being answered as `failed` or
 *  from a stored copy. */
export function isProgrammingError(error: unknown): boolean {
	return error instanceof TypeError || error instanceof RangeError;
}
