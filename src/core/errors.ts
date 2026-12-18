import { redactText, redactUrl } from './redact';

/** Where an error of this package keeps the names of its classes. `Symbol.for`: the ESM and the
 *  CommonJS build are two copies of every class, so `instanceof` fails across them, while a
 *  registered symbol is the same in both. */
const ERROR_KINDS = Symbol.for('music-api-toolkit.error-kinds');

/** Adds `name` to the class names `error` carries; every error class of the package calls it
 *  in its constructor, after `super`, with its own class name (unique package-wide). */
export function brandError(error: MusicApiError, name: string): void {
	const kinds = (error as unknown as Record<symbol, unknown>)[ERROR_KINDS];
	if (Array.isArray(kinds)) {
		kinds.push(name);
		return;
	}
	Object.defineProperty(error, ERROR_KINDS, { value: [name], enumerable: false, configurable: true });
}

/** Whether `value` is an error of this package of the class `name` or a subclass of it, from
 *  whichever copy of the package (ESM or CommonJS) it was thrown. A getter that throws counts as
 *  no brand. */
export function hasErrorBrand(value: unknown, name: string): boolean {
	if (typeof value !== 'object' || value === null) return false;
	try {
		const kinds = (value as Record<symbol, unknown>)[ERROR_KINDS];
		return Array.isArray(kinds) && kinds.includes(name);
	} catch {
		return false;
	}
}

export interface MusicApiErrorOptions {
	/** The module that raises the error ('wikidata', 'apple-music', …); see
	 *  `MusicApiError.provider`. */
	provider?: string | undefined;
	cause?: unknown;
}

/**
 * Base of every error the library throws on purpose: `isMusicApiError` separates them from
 * programming errors. Test an error with the `is…` guards (`isHttpError`, `isRateLimitError`,
 * …), not with `instanceof`: the guards read a mark every error of the package carries, which
 * holds when the package is loaded twice (an ESM and a CommonJS copy in one process), where
 * `instanceof` against the other copy's class is `false`.
 *
 * `provider` is the module that raised the error: for HTTP, network and timeout errors the one
 * that sent the request (`wikimedia` for every Wikimedia host), for `ParseError` the one that
 * judged the answer, for `ConfigError` the one being configured; absent for an error of a core
 * helper called on its own.
 */
export class MusicApiError extends Error {
	readonly provider?: string;

	constructor(message: string, options?: MusicApiErrorOptions) {
		super(message, options?.cause === undefined ? undefined : { cause: options.cause });
		// A consumer toolchain that compiles classes down to ES5 loses the prototype chain of
		// an `Error` subclass; without this `instanceof` fails there.
		Object.setPrototypeOf(this, new.target.prototype);
		this.name = 'MusicApiError';
		brandError(this, 'MusicApiError');
		this.provider = options?.provider;
		// A runtime whose `Error` ignores the options bag would drop the cause.
		if (options?.cause !== undefined && this.cause === undefined) {
			Object.defineProperty(this, 'cause', {
				value: options.cause,
				configurable: true,
				writable: true,
			});
		}
	}
}

/** Invalid configuration of a client factory or a core creator (`createMemoryCache`,
 *  `createSemaphore`, …): an unknown option, a value out of its range, a missing or
 *  browser-like User-Agent, no `fetch` available. Detected when the factory runs, before any
 *  request; never retried. An invalid argument of a method call is a `TypeError` or
 *  `RangeError` instead. */
export class ConfigError extends MusicApiError {
	constructor(message: string, options?: MusicApiErrorOptions) {
		super(message, options);
		this.name = 'ConfigError';
		brandError(this, 'ConfigError');
	}
}

export interface TimeoutErrorOptions extends MusicApiErrorOptions {
	timeoutMs: number;
	/** The request was never sent: it was still waiting for its turn. Default `false`. */
	queued?: boolean | undefined;
}

/** No complete answer (headers AND body) within `timeoutMs`, or, with `queued: true`, a
 *  request that was not sent within its `maxQueueMs`: the host was never asked. */
export class TimeoutError extends MusicApiError {
	readonly timeoutMs: number;
	/** `true` for a request that was not sent: it spent its bound waiting for its turn. A
	 *  queued timeout says nothing about the host. */
	readonly queued: boolean;

	constructor(message: string, options: TimeoutErrorOptions) {
		super(message, options);
		this.name = 'TimeoutError';
		brandError(this, 'TimeoutError');
		this.timeoutMs = options.timeoutMs;
		this.queued = options.queued === true;
	}
}

export interface StalledErrorOptions extends MusicApiErrorOptions {
	/** What is left of the cool-down, in ms. */
	retryAfterMs: number;
}

/** The request was not sent: the requests before it on the same lane timed out or lost their
 *  connection one after the other, and the client refuses at once for a cool-down instead of
 *  making each caller wait out a timeout of its own (see `createStallBreaker`). `cause` is
 *  the last of those failures. A later call after `retryAfterMs` is sent again. */
export class StalledError extends MusicApiError {
	readonly retryAfterMs: number;

	constructor(message: string, options: StalledErrorOptions) {
		super(message, options);
		this.name = 'StalledError';
		brandError(this, 'StalledError');
		this.retryAfterMs = options.retryAfterMs;
	}
}

export interface NetworkErrorOptions extends MusicApiErrorOptions {
	/** The URL of the request that failed, as sent. Never stored: it only tells the constructor
	 *  which query values and credentials to take out of the cause. */
	url?: string | undefined;
	/** Values that must not appear anywhere in the error: the token or key the request carried
	 *  in a HEADER, which `url` cannot name. Never stored. Each is taken out of the message and
	 *  of every level of the cause, as given, percent-encoded and in base64; `redactText` states
	 *  what that does not catch. Default: none. */
	secrets?: readonly string[] | undefined;
}

/** What tells `redactText` which values to take out: never stored on an error. */
interface Redaction {
	url: string | undefined;
	secrets: readonly string[] | undefined;
}

/** How far down a chain of causes the summary goes. */
const CAUSE_DEPTH = 4;

function readField(source: object, field: string): unknown {
	try {
		return (source as Record<string, unknown>)[field];
	} catch {
		return undefined;
	}
}

/** What an error of the library keeps of a foreign one: its `name`, its `message` and a string
 *  or numeric `code`, each through `redactText`, and the same for its own `cause`. A NEW
 *  object: no other field of the original (`input`, `url`, `request`, `stack`) is carried over.
 *  A string is kept as a redacted string; a function is dropped. */
function summarizeCause(cause: unknown, redaction: Redaction, depth: number): unknown {
	function clean(text: string): string {
		return redactText(text, redaction.url, redaction.secrets);
	}
	if (cause === undefined || cause === null) return undefined;
	if (typeof cause === 'string') return clean(cause);
	if (typeof cause !== 'object') return typeof cause === 'function' ? undefined : cause;
	const name = readField(cause, 'name');
	const message = readField(cause, 'message');
	const code = readField(cause, 'code');
	const summary = new Error(typeof message === 'string' ? clean(message) : '');
	if (typeof name === 'string' && name !== '') summary.name = clean(name);
	if (typeof code === 'string') {
		Object.defineProperty(summary, 'code', { value: clean(code), enumerable: true });
	} else if (typeof code === 'number') {
		Object.defineProperty(summary, 'code', { value: code, enumerable: true });
	}
	const inner =
		depth < CAUSE_DEPTH ? summarizeCause(readField(cause, 'cause'), redaction, depth + 1) : undefined;
	if (inner !== undefined) {
		Object.defineProperty(summary, 'cause', { value: inner, configurable: true, writable: true });
	}
	// The summary is created here, so its stack names this file and not the caller's request;
	// its first line repeats name and message, which are clean. Nothing of the original's
	// stack is copied.
	return summary;
}

/**
 * `fetch` itself rejected (DNS, connection reset, offline), or the body read failed.
 *
 * Safe to log and to hand to a crash reporter whatever the fetch implementation threw: some put
 * the full request URL, query string included, into their message or into fields of the error.
 * `cause` is therefore never the original object but a summary of it (an `Error` with the
 * original's `name`, redacted `message`, `code` and summarised `cause` chain, four levels
 * deep), and `message` goes through `redactText` as well (its URLs cut down, `secrets` and
 * named credentials taken out). Pass the request's `url` so its query values are recognised in
 * the cause outside a URL too, and in `secrets` every token or key the request carried in a
 * header: some HTTP libraries quote the request's headers in their error. Write the message
 * with the URL as `redactUrl` returns it, never a query value outside a URL. To test
 * what failed, read `cause.name` and `cause.code`; `instanceof` on the cause does not see the
 * original class.
 *
 * What this cannot promise is in the comment of `redactText`: a secret is found by its value
 * (as given, percent-encoded, base64) or by the position it stands in (`Authorization: …`,
 * `Bearer …`, `apikey=…`), not in a spelling nobody named. A secret that is neither passed
 * here nor in the URL, and stands under no such name, stays in the text.
 */
export class NetworkError extends MusicApiError {
	constructor(message: string, options?: NetworkErrorOptions) {
		const redaction: Redaction = { url: options?.url, secrets: options?.secrets };
		// The message is the caller's own text: every URL in it is cut down and `secrets` and
		// named credentials are taken out, but the query values of `url` are not searched for
		// in it. Four-letter values such as a search term "wikidata" or "apple" would otherwise
		// blank the host and path the message was written to show.
		super(redactText(message, undefined, redaction.secrets), {
			provider: options?.provider,
			cause: summarizeCause(options?.cause, redaction, 0),
		});
		this.name = 'NetworkError';
		brandError(this, 'NetworkError');
	}
}

export interface HttpErrorOptions extends MusicApiErrorOptions {
	/** The HTTP status received, or for a refusal without a response the status the pause it
	 *  stands for began with. */
	status: number;
	/** Stored redacted, whatever is passed. */
	url: string;
	/** The provider's own error code, when the answer named one (`DIS1004`, `40403`, …). */
	code?: string | undefined;
	/** How long the provider asked the client to stay away, in ms (from `Retry-After`, or what
	 *  is left of a pause in force). */
	retryAfterMs?: number | undefined;
}

/** A response with a non-ok status that the calling module does not treat as a definitive
 *  miss. `url` is REDACTED (origin + path, see `redactUrl`): query strings carry API keys.
 *  `code` is the provider's own error code when the body named one. The constructor redacts
 *  `url` only: a subclass that writes its own message keeps keys and tokens out of it. */
export class HttpError extends MusicApiError {
	readonly status: number;
	readonly url: string;
	readonly code?: string;
	/** From `Retry-After`, in ms, when the response carried a usable one. */
	readonly retryAfterMs?: number;

	constructor(message: string, options: HttpErrorOptions) {
		super(message, options);
		this.name = 'HttpError';
		brandError(this, 'HttpError');
		this.status = options.status;
		this.url = redactUrl(options.url);
		this.code = options.code;
		this.retryAfterMs = options.retryAfterMs;
	}
}

/** The provider asked the client to slow down: HTTP 429, or what a module reads the same way
 *  (a 503 throttle, a throttle code in a body under HTTP 200, a request refused while a pause
 *  lasts); `status` is what was received, or the status the pause stands for. A subclass so
 *  callers can branch without comparing status numbers; provider modules subclass it further
 *  where they can tell budgets apart (per-second vs. per-day). */
export class RateLimitError extends HttpError {
	constructor(message: string, options: HttpErrorOptions) {
		super(message, options);
		this.name = 'RateLimitError';
		brandError(this, 'RateLimitError');
	}
}

export interface ParseErrorOptions extends MusicApiErrorOptions {
	/** Stored redacted, whatever is passed. */
	url: string;
	/** As `NetworkErrorOptions.secrets`: taken out of the message and the cause. Never stored. */
	secrets?: readonly string[] | undefined;
}

/** An ok response whose body is not valid JSON, or not the document the endpoint promises (a
 *  search cut short, an entity read that does not mention the asked item, a body without the
 *  expected member): every module reports a malformed answer with this class, `provider`
 *  naming the module that judged it. Says nothing about the resource, so it is an error (never
 *  cached), not a miss.
 *
 *  `cause` is a summary of what is passed (name, message, code, as for `NetworkError`), never
 *  that object, with the query values of `url` and the `secrets` taken out; `message` goes
 *  through `redactText` as well, as for `NetworkError`. `requestJson` additionally removes the
 *  piece of the body a JSON parser quotes in its message. */
export class ParseError extends MusicApiError {
	readonly url: string;

	constructor(message: string, options: ParseErrorOptions) {
		super(redactText(message, undefined, options.secrets), {
			provider: options.provider,
			cause: summarizeCause(options.cause, { url: options.url, secrets: options.secrets }, 0),
		});
		this.name = 'ParseError';
		brandError(this, 'ParseError');
		this.url = redactUrl(options.url);
	}
}

/** An error of this package, from either copy of it (see `MusicApiError`). */
export function isMusicApiError(value: unknown): value is MusicApiError {
	return hasErrorBrand(value, 'MusicApiError');
}

/** A `ConfigError`, from either copy of the package. */
export function isConfigError(value: unknown): value is ConfigError {
	return hasErrorBrand(value, 'ConfigError');
}

/** An `HttpError` (a `RateLimitError` and every provider subclass included), from either copy
 *  of the package; with `status`, only one whose `status` is that number. */
export function isHttpError(value: unknown, status?: number): value is HttpError {
	return (
		hasErrorBrand(value, 'HttpError') && (status === undefined || (value as HttpError).status === status)
	);
}

/** A `RateLimitError` (provider subclasses included), from either copy of the package. */
export function isRateLimitError(value: unknown): value is RateLimitError {
	return hasErrorBrand(value, 'RateLimitError');
}

/** A `TimeoutError`, from either copy of the package. `queued` tells a request that was never
 *  sent from one the host did not answer in time. */
export function isTimeoutError(value: unknown): value is TimeoutError {
	return hasErrorBrand(value, 'TimeoutError');
}

/** A `NetworkError`, from either copy of the package. */
export function isNetworkError(value: unknown): value is NetworkError {
	return hasErrorBrand(value, 'NetworkError');
}

/** A `ParseError` (a malformed answer, whichever module judged it), from either copy of the
 *  package. */
export function isParseError(value: unknown): value is ParseError {
	return hasErrorBrand(value, 'ParseError');
}

/** A `StalledError`, from either copy of the package. */
export function isStalledError(value: unknown): value is StalledError {
	return hasErrorBrand(value, 'StalledError');
}
