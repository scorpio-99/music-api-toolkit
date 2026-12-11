import { redactText, type Logger } from '../core/internal';
import { ignoreRejection } from './callbacks';

/** Tokens remembered at most. A client holds one at a time; the older ones are kept because an
 *  answer to a request sent before a renewal may still quote the token it was sent with. */
const MAX_SECRETS = 8;
/** A shorter string is not a developer token (a signed JWT has well over a hundred characters),
 *  and replacing every occurrence of one would blank ordinary words. */
const MIN_SECRET_LENGTH = 8;
/** How far into a log context the scrub goes. */
const MAX_DEPTH = 6;

export interface SecretScrubber {
	/** Every developer token the client holds or sends goes through here first. */
	remember(secret: unknown): void;
	/** The remembered tokens, newest last: what core's request path takes out of the errors it
	 *  throws (`JsonRequest.secrets`). */
	list(): readonly string[];
	/** `text` with every remembered token replaced, in the spellings core's `redactText` looks
	 *  for (as given, percent-encoded, base64), and with what `redactText` takes out by position
	 *  (`Authorization: …`, `Bearer …`, `token=…`, URL queries). Its limits are `redactText`'s:
	 *  another letter case or a token cut in two is not found. */
	text(text: string): string;
	/** A logger that scrubs the message and every string of the context, and that cannot fail
	 *  the read it reports on: a logger that throws or returns a rejecting promise is ignored. */
	logger(logger: Logger): Logger;
}

/** The per-client record of the tokens that must not leave it in an error or a log line. */
export function createSecretScrubber(): SecretScrubber {
	const secrets: string[] = [];

	function remember(secret: unknown): void {
		if (typeof secret !== 'string') return;
		const token = secret.trim();
		if (token.length < MIN_SECRET_LENGTH) return;
		const held = secrets.indexOf(token);
		if (held !== -1) secrets.splice(held, 1);
		secrets.push(token);
		if (secrets.length > MAX_SECRETS) secrets.shift();
	}

	function text(value: string): string {
		return redactText(value, undefined, secrets);
	}

	/** A copy of a log context with its strings scrubbed. */
	function copy(value: unknown, depth: number): unknown {
		if (typeof value === 'string') return text(value);
		if (typeof value !== 'object' || value === null) return value;
		if (depth >= MAX_DEPTH) return undefined;
		if (Array.isArray(value)) return value.map((entry) => copy(entry, depth + 1));
		if (value instanceof Error) return text(`${value.name}: ${value.message}`);
		const result: Record<string, unknown> = {};
		for (const [name, entry] of Object.entries(value)) result[text(name)] = copy(entry, depth + 1);
		return result;
	}

	function logger(inner: Logger): Logger {
		function line(level: 'debug' | 'warn', message: string, context?: Record<string, unknown>): void {
			try {
				const returned: unknown =
					context === undefined
						? inner[level](text(message))
						: inner[level](text(message), copy(context, 0) as Record<string, unknown>);
				ignoreRejection(returned);
			} catch {
				// A logger is an observer: its failure is not the read's.
			}
		}
		return {
			debug: (message, context) => line('debug', message, context),
			warn: (message, context) => line('warn', message, context),
		};
	}

	return { remember, list: () => [...secrets], text, logger };
}
