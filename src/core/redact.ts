/** Origin + path of `url`, query and fragment dropped. Error messages and log lines use this,
 *  never the full URL: a key in the query string must not reach a crash report. Credentials in
 *  the authority (`user:secret@host`) are dropped as well. */
export function redactUrl(url: string): string {
	// Plain string work, no `URL`: some mobile runtimes ship a `URL` whose getters throw, and
	// the input may not be a valid URL in the first place.
	const end = url.search(/[?#]/);
	const base = end === -1 ? url : url.slice(0, end);
	return base.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1');
}
