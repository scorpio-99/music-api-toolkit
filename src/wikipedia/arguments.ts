import { assertKnownFields, shownValue } from '../core/internal';

function invalidOption(message: string): never {
	throw new TypeError(`wikipedia: ${message}`);
}

/** The options of an exported helper: left out, or an object whose fields are all `known`
 *  (`TypeError` otherwise). An option under a name nothing reads would leave its default in
 *  force without a word. */
export function assertCallOptions(name: string, options: unknown, known: readonly string[]): void {
	if (options === undefined) return;
	if (typeof options !== 'object' || options === null || Array.isArray(options)) {
		invalidOption(
			`\`${name}\` must be an object, got ${Array.isArray(options) ? 'an array' : shownValue(options)}.`,
		);
	}
	assertKnownFields(invalidOption, '', options, known);
}
