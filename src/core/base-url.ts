import { ConfigError } from './errors';
import { redactUrl } from './redact';

export interface BaseUrlOptions {
	/** The module's short name: the error's `provider` and the prefix of its message. */
	provider: string;
	/** The option's name in the message. Default `'baseUrl'`. */
	field?: string | undefined;
	/** `true` accepts `http:` for a loopback host (`localhost`, `127.0.0.0/8`, `[::1]`): a
	 *  local test server or proxy, where nothing leaves the device. Every other host needs
	 *  `https:` whatever this says. Default `false`. */
	allowLoopbackHttp?: boolean | undefined;
}

const URL_SHAPE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)(.*)$/;
const HOST_AND_PORT = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const IPV4_LOOPBACK = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
/** RFC 3986 `pchar` without `%`, which is checked as an escape of its own. */
const PATH_CHARACTERS = /^[A-Za-z0-9\-._~!$&'()*+,;=:@]*$/;
const DEFAULT_PORT: Readonly<Record<string, string>> = { http: '80', https: '443' };

function isLoopback(host: string): boolean {
	if (host === 'localhost' || host === '[::1]') return true;
	const octets = IPV4_LOOPBACK.exec(host);
	return octets !== null && octets.slice(1).every((octet) => Number(octet) <= 255);
}

/** Whether every label of a host name is a DNS label, or the host is an IP literal. */
function isHostName(host: string): boolean {
	if (host.startsWith('[')) return host.endsWith(']') && host.includes(':');
	return host.split('.').every((label) => HOST_LABEL.test(label));
}

/** The reason `path` is refused, or `undefined` for a usable one. */
function pathProblem(path: string): string | undefined {
	if (path === '') return undefined;
	const segments = path.slice(1).split('/');
	// Trailing slashes are dropped by the caller, so only inner empty segments are refused.
	while (segments.length > 0 && segments[segments.length - 1] === '') segments.pop();
	for (const segment of segments) {
		if (segment === '') return 'contains an empty path segment ("//")';
		const plain = segment.replace(/%[0-9A-Fa-f]{2}/g, '');
		if (plain.includes('%')) return 'contains a "%" that starts no escape';
		if (!PATH_CHARACTERS.test(plain)) return 'contains a character a URL path does not take';
		// A dot segment is resolved away by `fetch`: the request would leave the given path.
		if (/^(?:\.|%2e){1,2}$/i.test(segment)) return 'contains a "." or ".." segment';
	}
	return undefined;
}

/**
 * The `baseUrl` of a client that sends a credential, checked and normalised; throws
 * `ConfigError` (with `provider`) for anything else. A credential follows this URL, so a typo
 * must not send it in clear text or to a host other than the one written.
 *
 * Accepted: `https://host[:port][/path]` with a DNS host name or an IP literal, ASCII only (an
 * international domain name is given in its `xn--` form). Refused: any other scheme, `http:`
 * unless `allowLoopbackHttp` is set and the host is a loopback one, userinfo (`user:pw@`), a
 * query, a fragment, whitespace, control characters, `\`, a scheme-relative `//host`, an empty
 * or malformed host, a port outside 1–65535, and a path with an empty, `.` or `..` segment or
 * a broken `%` escape.
 *
 * Normalised: scheme and host in lower case, the scheme's default port dropped, trailing
 * slashes dropped, so a caller appends paths that start with `/`
 * (`https://Proxy.example:443/api/` → `https://proxy.example/api`). The message never quotes
 * a userinfo, query or fragment of the value.
 */
export function assertBaseUrl(value: unknown, options: BaseUrlOptions): string {
	const { provider } = options;
	const field = options.field ?? 'baseUrl';
	function fail(problem: string): never {
		throw new ConfigError(`${provider}: \`${field}\` ${problem}.`, { provider });
	}
	if (typeof value !== 'string') {
		fail(`must be a string, got ${value === null ? 'null' : typeof value}`);
	}
	const shown = JSON.stringify(redactUrl(value));
	if (/[^\x21-\x7E]/.test(value)) fail(`contains whitespace, a control or a non-ASCII character: ${shown}`);
	if (value.includes('\\')) fail(`contains a backslash: ${shown}`);
	if (value.includes('?')) fail(`must not carry a query: ${shown}`);
	if (value.includes('#')) fail(`must not carry a fragment: ${shown}`);
	const parts = URL_SHAPE.exec(value);
	if (parts === null) fail(`must be an absolute URL such as "https://host/path", got ${shown}`);
	const scheme = (parts[1] as string).toLowerCase();
	const authority = parts[2] as string;
	const path = parts[3] as string;
	if (authority.includes('@')) fail(`must not carry a user name or password: ${shown}`);
	const hostAndPort = HOST_AND_PORT.exec(authority);
	const host = hostAndPort?.[1]?.toLowerCase();
	if (hostAndPort === null || host === undefined || !isHostName(host)) {
		fail(`names no valid host: ${shown}`);
	}
	const port = hostAndPort[2];
	if (port !== undefined && !(Number(port) >= 1 && Number(port) <= 65_535)) {
		fail(`has a port outside 1-65535: ${shown}`);
	}
	if (scheme === 'http') {
		if (!isLoopback(host)) fail(`must use https: a credential would travel in clear text (${shown})`);
		if (options.allowLoopbackHttp !== true) {
			fail(
				`must use https; plain http is accepted for a loopback host only when the client is configured to allow it (${shown})`,
			);
		}
	} else if (scheme !== 'https') {
		fail(`must use https, got the scheme "${scheme}"`);
	}
	const problem = pathProblem(path);
	if (problem !== undefined) fail(`${problem}: ${shown}`);
	const portNumber = port === undefined ? undefined : String(Number(port));
	const keptPort = portNumber === undefined || portNumber === DEFAULT_PORT[scheme] ? '' : `:${portNumber}`;
	return `${scheme}://${host}${keptPort}${withoutTrailingSlashes(path)}`;
}

/** `path` without its trailing slashes. A loop, not `/\/+$/`: that pattern retries every slash
 *  of a run that does not end the text, which is quadratic in the run. */
function withoutTrailingSlashes(path: string): string {
	let end = path.length;
	while (end > 0 && path.charCodeAt(end - 1) === 47) end--;
	return path.slice(0, end);
}
