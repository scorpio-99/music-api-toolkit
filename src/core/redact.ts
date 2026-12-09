/** `text` without the characters a URL parser drops before it reads a URL: tab and line breaks
 *  anywhere, control characters and spaces at both ends. */
function withoutIgnoredCharacters(text: string): string {
	const compact = text.replace(/[\t\n\r]/g, '');
	let start = 0;
	let end = compact.length;
	while (start < end && compact.charCodeAt(start) <= 0x20) start++;
	while (end > start && compact.charCodeAt(end - 1) <= 0x20) end--;
	return compact.slice(start, end);
}

/** Origin + path of `url`, query and fragment dropped. Error messages and log lines use this,
 *  never the full URL: a key in the query string must not reach a crash report. Credentials in
 *  the authority (`user:secret@host`) are dropped as well.
 *
 *  It reads the input the way a fetch implementation does, not the way it is spelled: leading
 *  whitespace is ignored, `\` counts as `/`, the scheme may be missing (`//host`) or followed
 *  by any number of slashes, and the userinfo ends at the LAST `@` of the authority. The path
 *  is kept as it is: a secret must never be put there. */
export function redactUrl(url: string): string {
	// Plain string work, no `URL`: some mobile runtimes ship a `URL` whose getters throw, and
	// the input may not be a valid URL in the first place.
	const text = withoutIgnoredCharacters(url).replace(/\\/g, '/');
	const end = text.search(/[?#]/);
	const base = end === -1 ? text : text.slice(0, end);
	return base.replace(/^([a-z][a-z0-9+.-]*:\/*|\/\/)[^/]*@/i, '$1');
}

const REDACTED = '[redacted]';
/** Shorter parameter values are left alone: they are page sizes and language codes, and
 *  blanking every "20" would leave nothing readable of a message. */
const MIN_SECRET_LENGTH = 4;

/** Anything URL-shaped inside running text: a scheme, or two slashes, up to the next
 *  whitespace, quote or angle bracket. */
const URL_IN_TEXT = /(?:[a-z][a-z0-9+.-]*:[\\/]*|[\\/]{2})[^\s"'<>`]+/gi;
/** A query string on its own (a relative URL in a message). */
const QUERY_IN_TEXT = /\?[^\s"'<>`=&]+=[^\s"'<>`]*/g;

function decoded(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

/** What `url` carries that must not be repeated: its query string, its fragment, each
 *  parameter value and the userinfo, as written and percent-decoded. */
function secretsOf(url: string): string[] {
	const text = withoutIgnoredCharacters(url).replace(/\\/g, '/');
	const found: string[] = [];
	const userinfo = /^(?:[a-z][a-z0-9+.-]*:\/*|\/\/)([^/?#]*)@/i.exec(text)?.[1];
	if (userinfo !== undefined) found.push(userinfo, ...userinfo.split(':'));
	const queryStart = text.indexOf('?');
	const fragmentStart = text.indexOf('#');
	if (fragmentStart !== -1) found.push(text.slice(fragmentStart + 1));
	if (queryStart !== -1 && (fragmentStart === -1 || queryStart < fragmentStart)) {
		const query = text.slice(queryStart + 1, fragmentStart === -1 ? undefined : fragmentStart);
		found.push(query);
		for (const pair of query.split('&')) {
			const equals = pair.indexOf('=');
			if (equals !== -1) found.push(pair.slice(equals + 1));
		}
	}
	const all = new Set<string>();
	for (const secret of found) {
		for (const form of [secret, decoded(secret), decoded(secret.replace(/\+/g, ' '))]) {
			if (form.length >= MIN_SECRET_LENGTH) all.add(form);
		}
	}
	// Longest first, so a value is not left half-replaced by a shorter one it contains.
	return [...all].sort((a, b) => b.length - a.length);
}

/** `text` (a foreign error message, a log detail) with everything that may be a secret taken
 *  out: every URL inside it is cut down as `redactUrl` does, a bare query string is dropped,
 *  and, when the request's `url` is given, each literal occurrence of that URL's query string,
 *  fragment, userinfo and parameter values of four characters or more is replaced. */
export function redactText(text: string, url?: string): string {
	let result = text;
	// Literal secrets first: once a URL in the text is cut, what is left of it no longer
	// lines up with the request's own spelling.
	if (url !== undefined) {
		for (const secret of secretsOf(url)) result = result.split(secret).join(REDACTED);
	}
	return result.replace(URL_IN_TEXT, (match) => redactUrl(match)).replace(QUERY_IN_TEXT, '');
}
