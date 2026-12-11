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
 *  whitespace, quote or angle bracket. The scheme is read up to 32 characters back from its
 *  colon: unbounded, a long run of letters without one costs the square of its length. */
const URL_IN_TEXT = /(?:[a-z][a-z0-9+.-]{0,31}:[\\/]*|[\\/]{2})[^\s"'<>`]+/gi;
/** A query string on its own (a relative URL in a message). The name excludes `?` as well: with
 *  it, every `?` of a long run would scan to the end of the run, the square of its length. */
const QUERY_IN_TEXT = /\?[^\s"'<>`=&?]+=[^\s"'<>`]*/g;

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

/** The standard base64 alphabet, in digit order. */
export const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** The UTF-8 bytes of `text`. Written out: `TextEncoder` is not a global on every runtime the
 *  library runs on. An unpaired surrogate is encoded as it stands, which no decoder accepts
 *  and which therefore matches nothing. */
export function utf8Bytes(text: string): number[] {
	const bytes: number[] = [];
	for (const character of text) {
		const code = character.codePointAt(0) as number;
		if (code < 0x80) bytes.push(code);
		else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
		else if (code < 0x10000) {
			bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
		} else {
			bytes.push(
				0xf0 | (code >> 18),
				0x80 | ((code >> 12) & 0x3f),
				0x80 | ((code >> 6) & 0x3f),
				0x80 | (code & 0x3f),
			);
		}
	}
	return bytes;
}

/** `bytes` in base64, standard alphabet, without padding. */
export function base64Encode(bytes: ArrayLike<number>): string {
	return base64FromBytes(bytes, BASE64_ALPHABET);
}

/** `bytes` in the URL-safe base64 alphabet (`-`, `_`) without padding: how a JWT segment is
 *  written. */
export function base64UrlEncode(bytes: ArrayLike<number>): string {
	return base64FromBytes(bytes, BASE64_URL);
}

function base64FromBytes(bytes: ArrayLike<number>, alphabet: string): string {
	let result = '';
	for (let index = 0; index < bytes.length; index += 3) {
		const first = bytes[index] as number;
		const second = index + 1 < bytes.length ? (bytes[index + 1] as number) : undefined;
		const third = index + 2 < bytes.length ? (bytes[index + 2] as number) : undefined;
		result += alphabet.charAt(first >> 2);
		result += alphabet.charAt(((first & 3) << 4) | ((second ?? 0) >> 4));
		if (second === undefined) break;
		result += alphabet.charAt(((second & 15) << 2) | ((third ?? 0) >> 6));
		if (third === undefined) break;
		result += alphabet.charAt(third & 63);
	}
	return result;
}

/** `text` in base64, standard alphabet, without padding. */
function base64(text: string): string {
	return base64Encode(utf8Bytes(text));
}

function encoded(text: string): string {
	try {
		return encodeURIComponent(text);
	} catch {
		return text;
	}
}

/** The spellings of the caller's `secrets` that are looked for: each value as given, trimmed,
 *  percent-encoded (and the form-encoded variant with `+` for a space), and in base64 with the
 *  standard and the URL-safe alphabet. Values under four characters are skipped. */
function spellingsOf(secrets: readonly string[]): string[] {
	const all = new Set<string>();
	for (const secret of secrets) {
		if (typeof secret !== 'string') continue;
		for (const value of [secret, secret.trim()]) {
			if (value.length < MIN_SECRET_LENGTH) continue;
			const percent = encoded(value);
			const plain = base64(value);
			const urlSafe = plain.replace(/\+/g, '-').replace(/\//g, '_');
			const padding = '='.repeat((4 - (plain.length % 4)) % 4);
			for (const form of [
				value,
				percent,
				percent.replace(/%20/g, '+'),
				// With and without the padding: the unpadded form alone would leave the `=` behind.
				plain + padding,
				plain,
				urlSafe + padding,
				urlSafe,
			]) {
				all.add(form);
			}
		}
	}
	return [...all].sort((a, b) => b.length - a.length);
}

/** A credential by its position, whatever its value: what follows `Authorization` (as a
 *  header line, a JSON field or an object dump), and a `Bearer` / `Basic` scheme with a
 *  credential of eight characters or more wherever it stands. */
const AUTHORIZATION_IN_TEXT = /((?:proxy-)?authorization["']?\s*[:=]\s*)(["']?)[^\r\n"',;}]+/gi;
const SCHEME_IN_TEXT = /\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
/** A value by the name it is given under: `apikey=…`, `"api_key": "…"`, `x-api-key: …`,
 *  `access_token=…`, `Music-User-Token: …`, `client_secret=…`, `password=…`, `token=…`. */
const NAMED_SECRET_IN_TEXT =
	/((?:\b|_)(?:api[-_ ]?key|token|secret|password|passwd)["']?\s*[:=]\s*)(["']?)(?:\[redacted\]|[^\s"'&,;<>}\]]+)/gi;

/**
 * `text` (a foreign error message, a log detail) with everything that may be a secret taken
 * out:
 *
 * - each occurrence of a value in `secrets` (the caller's token or key), as given,
 *   percent-encoded and in base64, standard and URL-safe;
 * - when the request's `url` is given, each literal occurrence of that URL's query string,
 *   fragment, userinfo and parameter values of four characters or more;
 * - what follows `Authorization:` and a `Bearer …` / `Basic …` credential, and the value
 *   after a name such as `apikey=`, `api_key:`, `access_token=`, `token=`, `secret=`,
 *   `password=`;
 * - every URL inside it is cut down as `redactUrl` does, and a bare query string is dropped.
 *
 * The limits. A value in `secrets` is found only in the spellings above: not in another letter
 * case, not cut in two (a message that quotes the first ten characters of a body), not hashed
 * or encrypted, not in base64 as PART of a longer encoded string (`user:secret` encoded as one
 * is a different text), and not when it is shorter than four characters. The patterns by
 * position see only the names listed; a secret under another name, or bare in running text,
 * passes unless it is in `secrets` or in `url`.
 *
 * The cost. Harmless text is taken out as well: text that merely resembles a credential
 * (`token: expected`) loses the word after the name; a value of `url` that is also a word of
 * the text goes wherever it stands (a search for "wikidata" turns `https://www.wikidata.org/…`
 * into `https://www.[redacted].org/…`); and any `word:` counts as a URL scheme, so the local
 * part of `mailto:me@host.org` is cut as if it were a user name. This is damage control for
 * messages the library does not write; it is not a reason to put a secret where it need not be.
 */
export function redactText(text: string, url?: string, secrets?: readonly string[]): string {
	let result = text;
	// Literal secrets first: once a URL in the text is cut, what is left of it no longer
	// lines up with the request's own spelling.
	if (secrets !== undefined) {
		for (const secret of spellingsOf(secrets)) result = result.split(secret).join(REDACTED);
	}
	if (url !== undefined) {
		for (const secret of secretsOf(url)) result = result.split(secret).join(REDACTED);
	}
	return result
		.replace(URL_IN_TEXT, (match) => redactUrl(match))
		.replace(QUERY_IN_TEXT, '')
		.replace(AUTHORIZATION_IN_TEXT, `$1$2${REDACTED}`)
		.replace(SCHEME_IN_TEXT, `$1$2${REDACTED}`)
		.replace(NAMED_SECRET_IN_TEXT, `$1$2${REDACTED}`);
}
