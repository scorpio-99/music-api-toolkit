import { ConfigError } from './errors';

export interface UserAgentParts {
	/** Product token: letters, digits, `.`, `_`, `-`. */
	name: string;
	/** Version token: letters, digits, `.`, `_`, `-`, `+`. */
	version: string;
	/** How an operator reaches you: an `https://` / `http://` URL or an e-mail address. */
	contact: string;
}

const NAME_TOKEN = /^[A-Za-z0-9._-]+$/;
const VERSION_TOKEN = /^[A-Za-z0-9._+-]+$/;
const BROWSER_TOKEN = /(?:^|[\s(;])(?:Mozilla|AppleWebKit|Gecko|Chrome|Safari|Firefox)\//i;
/** Default strings of HTTP stacks: they identify the library, not the application. A
 *  selection of the common ones, not a complete list: a product token that is not here is
 *  not thereby an application's own. */
const LIBRARY_PRODUCTS: ReadonlySet<string> = new Set([
	'okhttp',
	'node',
	'node-fetch',
	'undici',
	'axios',
	'curl',
	'python-requests',
	'dalvik',
	'cfnetwork',
	'darwin',
]);
/** The patterns take the host or domain whole and leave the dot inside it to `hasInnerDot`: a
 *  pattern that splits it around a dot (`[^…]+\.[^…]+`) tries every dot of a long run, the
 *  square of its length. */
const CONTACT_URL = /^https?:\/\/([^\s/?#@]+)(?:[/?#]\S*)?$/i;
const CONTACT_EMAIL = /^[^\s@<>()]+@([^\s@<>()]+)$/;

/** A dot with at least one character on each side. */
function hasInnerDot(text: string): boolean {
	return text.slice(1, -1).includes('.');
}

function isContact(contact: string): boolean {
	const host = CONTACT_URL.exec(contact)?.[1];
	if (host !== undefined && hasInnerDot(host)) return true;
	const domain = CONTACT_EMAIL.exec(contact)?.[1];
	return domain !== undefined && hasInnerDot(domain);
}

function fail(problem: string, provider: string | undefined): never {
	throw new ConfigError(
		`${provider === undefined ? '' : `${provider}: `}Invalid User-Agent: ${problem}. Expected "name/version (contact)", the contact being a URL or an e-mail address.`,
		{ provider },
	);
}

/** `"name/version (contact)"`, validated with `assertUserAgent`. `provider`, when given, is
 *  carried by the `ConfigError` and prefixes its message. */
export function createUserAgent(parts: UserAgentParts, provider?: string): string {
	if (typeof parts !== 'object' || parts === null) {
		fail('the parts must be an object with name, version and contact', provider);
	}
	if (typeof parts.name !== 'string' || !NAME_TOKEN.test(parts.name)) {
		fail('the name must be a product token of letters, digits, ".", "_" and "-"', provider);
	}
	if (typeof parts.version !== 'string' || !VERSION_TOKEN.test(parts.version)) {
		fail('the version must be a token of letters, digits, ".", "_", "-" and "+"', provider);
	}
	if (typeof parts.contact !== 'string') fail('the contact is missing', provider);
	return assertUserAgent(`${parts.name}/${parts.version} (${parts.contact.trim()})`, provider);
}

/** Returns `value` trimmed, or throws `ConfigError` naming what is wrong. Accepts
 *  `name/version (contact)` (further product tokens after it are allowed, and so are spaces
 *  inside the parentheses) and rejects: an empty string, a missing version or contact, a
 *  contact that is neither URL nor e-mail, non-ASCII or control characters, a browser string
 *  (`Mozilla/…`, or any `AppleWebKit/`, `Gecko/`, `Chrome/`, `Safari/`, `Firefox/` token) and a
 *  bare HTTP-library default as the product (`okhttp`, `node`, `node-fetch`, `undici`, `axios`,
 *  `curl`, `python-requests`, `Dalvik`, `CFNetwork`, `Darwin`).
 *
 *  Wikimedia answers a request without a User-Agent, or with a generic one, with HTTP 403 and
 *  asks never to copy a browser's; MusicBrainz asks for the same `name/version ( contact )`
 *  form. `provider`, when given, is carried by the `ConfigError` and prefixes its message. */
export function assertUserAgent(value: string, provider?: string): string {
	if (typeof value !== 'string') fail('it must be a string', provider);
	const text = value.trim();
	if (text === '') fail('it is empty', provider);
	// Control characters could split the header; non-ASCII is refused by fetch implementations.
	if (/[^\x20-\x7E]/.test(text)) fail('it contains control or non-ASCII characters', provider);
	if (BROWSER_TOKEN.test(text)) fail('it is a browser string, which identifies no application', provider);

	const product = /^([A-Za-z0-9._-]+)(?:\/([A-Za-z0-9._+-]+))?(.*)$/.exec(text);
	const name = product?.[1];
	if (product === null || name === undefined) fail('it must start with a product token', provider);
	if (LIBRARY_PRODUCTS.has(name.toLowerCase())) {
		fail(`"${name}" is the default of an HTTP library, not the name of an application`, provider);
	}
	if (product[2] === undefined) {
		fail('the version after the product name is missing ("name/version")', provider);
	}

	const rest = product[3] ?? '';
	const comment = /^\s*\(([^()]*)\)/.exec(rest);
	if (comment === null) {
		// An opening parenthesis is there, so the contact is not missing: it holds another
		// parenthesis or is never closed.
		fail(
			/^\s*\(/.test(rest)
				? 'the contact must not contain parentheses and must be closed with ")"'
				: 'the contact in parentheses is missing',
			provider,
		);
	}
	const contact = (comment[1] ?? '').trim();
	if (contact === '') fail('the contact is empty', provider);
	if (!isContact(contact)) {
		fail('the contact is neither an http(s) URL nor an e-mail address', provider);
	}
	return text;
}
