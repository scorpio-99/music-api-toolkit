import { redactText, redactUrl } from './redact';

export interface MusicApiErrorOptions {
	/** The module's short name ('wikidata', 'apple-music', …). */
	provider?: string;
	cause?: unknown;
}

/** Base of every error the library throws on purpose; `instanceof MusicApiError` separates
 *  them from programming errors. `provider` is the module's short name ('wikidata',
 *  'apple-music', …), absent for errors that belong to no provider. */
export class MusicApiError extends Error {
	readonly provider?: string;

	constructor(message: string, options?: MusicApiErrorOptions) {
		super(message, options?.cause === undefined ? undefined : { cause: options.cause });
		// A consumer toolchain that compiles classes down to ES5 loses the prototype chain of
		// an `Error` subclass; without this `instanceof` fails there.
		Object.setPrototypeOf(this, new.target.prototype);
		this.name = 'MusicApiError';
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

/** Invalid configuration, detected when a factory or helper is called: a missing or
 *  browser-like User-Agent, no `fetch` available, a non-positive concurrency. Never retried. */
export class ConfigError extends MusicApiError {
	constructor(message: string, options?: MusicApiErrorOptions) {
		super(message, options);
		this.name = 'ConfigError';
	}
}

export interface TimeoutErrorOptions extends MusicApiErrorOptions {
	timeoutMs: number;
	/** The request was never sent: it was still waiting for its turn. Default `false`. */
	queued?: boolean;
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
		this.retryAfterMs = options.retryAfterMs;
	}
}

export interface NetworkErrorOptions extends MusicApiErrorOptions {
	/** The URL of the request that failed, as sent. Never stored: it only tells the constructor
	 *  which query values and credentials to take out of the cause. */
	url?: string;
	/** Values that must not appear anywhere in the error: the token or key the request carried
	 *  in a HEADER, which `url` cannot name. Never stored. Each is taken out of the message and
	 *  of every level of the cause, as given, percent-encoded and in base64; `redactText` states
	 *  what that does not catch. Default: none. */
	secrets?: readonly string[];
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
	}
}

export interface HttpErrorOptions extends MusicApiErrorOptions {
	status: number;
	/** Stored redacted, whatever is passed. */
	url: string;
	code?: string;
	retryAfterMs?: number;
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
	}
}

export interface ParseErrorOptions extends MusicApiErrorOptions {
	/** Stored redacted, whatever is passed. */
	url: string;
	/** As `NetworkErrorOptions.secrets`: taken out of the cause. Never stored. */
	secrets?: readonly string[];
}

/** An ok response whose body is not valid JSON, or not the JSON value the endpoint answers
 *  with (a module says where it checks that). Says nothing about the resource, so it is
 *  an error (never cached), not a miss.
 *
 *  `cause` is a summary of what is passed (name, message, code, as for `NetworkError`), never
 *  that object, with the query values of `url` and the `secrets` taken out. `requestJson`
 *  additionally removes the piece of the body a JSON parser quotes in its message. */
export class ParseError extends MusicApiError {
	readonly url: string;

	constructor(message: string, options: ParseErrorOptions) {
		super(message, {
			provider: options.provider,
			cause: summarizeCause(options.cause, { url: options.url, secrets: options.secrets }, 0),
		});
		this.name = 'ParseError';
		this.url = redactUrl(options.url);
	}
}
