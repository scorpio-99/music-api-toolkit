// Paths and hrefs: what a caller hands to `request`, and the `next` a page names. Both carry
// the developer token wherever they lead, so nothing here lets one leave `baseUrl`.

export interface ParsedHref {
	/** `catalog`: `path` follows `/v1/catalog/{storefront}`. `global`: it follows `/v1`. */
	root: 'catalog' | 'global';
	/** Without the query. */
	path: string;
	query: Record<string, string>;
}

function decodeComponent(text: string): string {
	try {
		return decodeURIComponent(text.replace(/\+/g, ' '));
	} catch {
		return text;
	}
}

/** Splits `path?query` into its parts. */
function splitPathAndQuery(pathWithQuery: string): Omit<ParsedHref, 'root'> {
	const fragment = pathWithQuery.indexOf('#');
	const text = fragment === -1 ? pathWithQuery : pathWithQuery.slice(0, fragment);
	const mark = text.indexOf('?');
	const path = mark === -1 ? text : text.slice(0, mark);
	const query: Record<string, string> = {};
	if (mark !== -1) {
		for (const pair of text.slice(mark + 1).split('&')) {
			if (pair === '') continue;
			const equals = pair.indexOf('=');
			const name = decodeComponent(equals === -1 ? pair : pair.slice(0, equals));
			query[name] = equals === -1 ? '' : decodeComponent(pair.slice(equals + 1));
		}
	}
	return { path, query };
}

/** A `.` or `..` segment, spelt out or percent-encoded. */
function hasDotSegment(path: string): boolean {
	// As a URL parser reads it: `\` separates like `/`, tabs and line breaks vanish anywhere,
	// spaces and control characters at the end.
	for (const segment of path.split(/[\\/]/)) {
		// eslint-disable-next-line no-control-regex
		const plain = segment.replace(/[\u0000- ]/g, '').replace(/%2e/gi, '.');
		if (plain === '.' || plain === '..') return true;
	}
	return false;
}

/**
 * A path as the transport wants it, from any server-relative form a caller holds: the path
 * after the storefront (`/albums/123`), a `next` href exactly as Apple returned it
 * (`/v1/catalog/de/artists/1/albums?offset=25`), or a route outside the catalog written from
 * the API root (`/v1/storefronts`). A catalog href names its storefront; one that names
 * ANOTHER storefront than the request's throws, because following it would file one
 * country's page under another's cache key. A path that starts with `/v1/` and is not a
 * catalog href is sent as it stands, never appended to the storefront. A `.` or `..` segment
 * throws: a fetch resolves it, and the request would go to another route than the one named.
 */
export function parseCatalogHref(href: string, storefront: string): ParsedHref {
	if (typeof href !== 'string' || href === '') {
		throw new TypeError('apple-music: a path or `next` href must be a non-empty string.');
	}
	const prefixed = /^\/v1\/catalog\/([^/?#]+)(.*)$/.exec(href);
	let rest = href;
	let root: ParsedHref['root'] = 'catalog';
	if (prefixed) {
		if (prefixed[1] !== storefront) {
			throw new TypeError(
				`apple-music: the href belongs to storefront '${String(prefixed[1])}', the request to '${storefront}'.`,
			);
		}
		rest = prefixed[2] as string;
	} else if (/^\/v1\/[^/?#]/.test(href)) {
		root = 'global';
		rest = href.slice('/v1'.length);
	}
	if (!rest.startsWith('/')) {
		throw new TypeError(`apple-music: a path starts with '/', got ${JSON.stringify(href)}.`);
	}
	const parts = splitPathAndQuery(rest);
	if (hasDotSegment(parts.path)) {
		throw new TypeError(`apple-music: a path has no '.' or '..' segment, got ${JSON.stringify(href)}.`);
	}
	return { root, ...parts };
}

/** Anything a URL parser treats as a line break, a space or a control character. */
// eslint-disable-next-line no-control-regex
const UNSAFE_IN_HREF = /[\u0000- \u007f\\]/;

/**
 * What follows `baseUrl` in an absolute URL (`https://…`, `//…`), the text itself for a path,
 * and `null` for an absolute URL anywhere else: another host, port, scheme or userinfo, or
 * the right host without the path prefix `baseUrl` carries.
 */
export function withoutOwnOrigin(href: string, baseUrl: string): string | null {
	if (!/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('//')) return href;
	if (href.slice(0, baseUrl.length).toLowerCase() !== baseUrl.toLowerCase()) return null;
	const rest = href.slice(baseUrl.length);
	// `https://api.music.apple.com.evil.example/…` starts with the base URL too.
	return rest === '' || /^[/?#]/.test(rest) ? rest : null;
}

/**
 * A `next` as the path it names on the client's own host, or `null` when it must not be
 * followed. `next` is the server's text, and the request that follows it carries the developer
 * token: it is followed only as a path under `/v1/` of `baseUrl`. An absolute URL has to spell
 * `baseUrl` itself in front of that path (another host, another port, userinfo: `null`), and a
 * path with a `.` or `..` segment could leave `/v1/` once a fetch resolves it.
 */
export function ownPathOf(next: string, baseUrl: string): string | null {
	if (UNSAFE_IN_HREF.test(next)) return null;
	const rest = withoutOwnOrigin(next, baseUrl);
	if (rest === null || !rest.startsWith('/v1/')) return null;
	const end = rest.search(/[?#]/);
	if (hasDotSegment(end === -1 ? rest : rest.slice(0, end))) return null;
	return rest;
}
