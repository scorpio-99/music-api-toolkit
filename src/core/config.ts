import { ConfigError } from './errors';
import { assertUserAgent, createUserAgent, type UserAgentParts } from './user-agent';

/** Throws the error a validator reports with. A factory passes `configFailure(provider)`; a
 *  method that validates a call argument passes its own `TypeError` / `RangeError` thrower. */
export type Fail = (message: string) => never;

/** The `Fail` of a factory: a `ConfigError` carrying `provider`, its message prefixed
 *  `<provider>: `. */
export function configFailure(provider?: string): Fail {
	const prefix = provider === undefined ? '' : `${provider}: `;
	return (message) => {
		throw new ConfigError(`${prefix}${message}`, { provider });
	};
}

/** The `Fail` of a call argument out of its range: a `RangeError`, its message prefixed
 *  `<provider>: `. */
export function rangeFailure(provider: string): Fail {
	return (message) => {
		throw new RangeError(`${provider}: ${message}`);
	};
}

/** The `Fail` of a call argument of a wrong shape: a `TypeError`, its message prefixed
 *  `<provider>: `. */
export function typeFailure(provider: string): Fail {
	return (message) => {
		throw new TypeError(`${provider}: ${message}`);
	};
}

/** `value` as a message shows it: a number or a boolean as written, `null`, else its type. */
export function shownValue(value: unknown): string {
	if (value === null) return 'null';
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	return typeof value;
}

/** An option under a name nothing reads is a mistake the caller cannot see: the default would
 *  apply without a word. `where` is the group prefix (`'ttl.'`, or `''` at the top level). */
export function assertKnownFields(fail: Fail, where: string, value: object, known: readonly string[]): void {
	for (const field of Object.keys(value)) {
		if (!known.includes(field)) {
			fail(`unknown option \`${where}${field}\`; the options are ${known.join(', ')}.`);
		}
	}
}

/** `value` when it is a plain object whose fields are all `known`, `undefined` when it is left
 *  out; anything else (`null`, an array, a number) is refused. */
export function optionalObject<T extends object>(
	fail: Fail,
	name: string,
	value: T | null | undefined,
	known: readonly string[],
): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		fail(`\`${name}\` must be an object, got ${Array.isArray(value) ? 'an array' : shownValue(value)}.`);
	}
	assertKnownFields(fail, `${name}.`, value, known);
	return value;
}

/** `value`, or `fallback` when it is left out. `null` is not "left out": a value that went
 *  missing on its way into the configuration must not pass as the default. */
export function orDefault<T>(fail: Fail, name: string, value: T | null | undefined, fallback: T): T {
	if (value === null) fail(`\`${name}\` must not be null; leave it out for the default.`);
	return value === undefined ? fallback : value;
}

/** A finite number above zero. */
export function positiveNumber(fail: Fail, name: string, value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
		fail(`\`${name}\` must be a positive number, got ${shownValue(value)}.`);
	}
	return value;
}

/** A finite number, zero or above. */
export function nonNegativeNumber(fail: Fail, name: string, value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		fail(`\`${name}\` must be a non-negative number, got ${shownValue(value)}.`);
	}
	return value;
}

/** A finite number, zero or above, `fallback` when left out; `null` is refused. */
export function nonNegativeOrDefault(
	fail: Fail,
	name: string,
	value: number | null | undefined,
	fallback: number,
): number {
	return nonNegativeNumber(fail, name, orDefault(fail, name, value, fallback));
}

/** A whole number of at least one, `fallback` when left out; `null` is refused. */
export function positiveIntegerOrDefault(
	fail: Fail,
	name: string,
	value: number | null | undefined,
	fallback: number,
): number {
	return positiveInteger(fail, name, orDefault(fail, name, value, fallback));
}

/** A whole number of at least one. */
export function positiveInteger(fail: Fail, name: string, value: unknown): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
		fail(`\`${name}\` must be a positive integer, got ${shownValue(value)}.`);
	}
	return value;
}

/** A whole number, zero or above. */
export function nonNegativeInteger(fail: Fail, name: string, value: unknown): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
		fail(`\`${name}\` must be a non-negative integer, got ${shownValue(value)}.`);
	}
	return value;
}

/** A bound on the time a request waits for its turn: a number above zero (`Infinity`
 *  included), or `false` for none. */
export function queueBound(fail: Fail, name: string, value: unknown): number | false {
	if (value !== false && (typeof value !== 'number' || !(value > 0))) {
		fail(`\`${name}\` must be a positive number or false, got ${shownValue(value)}.`);
	}
	return value;
}

/** The User-Agent of a client that must send one: a string as given (checked by
 *  `assertUserAgent`) or the parts `createUserAgent` assembles. */
export function resolveUserAgent(userAgent: string | UserAgentParts, provider: string): string {
	if (typeof userAgent === 'object' && userAgent !== null) return createUserAgent(userAgent, provider);
	return assertUserAgent(userAgent, provider);
}
