// One builder per cache key, shared by writer and reader. A key carries everything its value
// depends on. The shapes are internal and may change between releases.

/** `title` in its space form. The clean-up rules are NOT part of the key: the value is the
 *  raw extract, cleaned on every read. */
export function extractKey(language: string, title: string, maxChars: number, introOnly: boolean): string {
	return `wikipedia:extract:v1:${language}:${title}:${maxChars}:${introOnly ? 'intro' : 'full'}`;
}

/** The resolved window is part of the key, so the key rolls over by itself when a new month
 *  or day becomes available. */
export function pageviewsKey(
	language: string,
	title: string,
	access: string,
	agent: string,
	granularity: string,
	start: string,
	end: string,
): string {
	return `wikipedia:pageviews:v1:${language}:${title}:${access}:${agent}:${granularity}:${start}:${end}`;
}

/** One article's summed views for a window: the entry of `totalStore: 'total'`. A scope of its
 *  own, so a number is never read where a series is expected. */
export function pageviewTotalKey(
	language: string,
	title: string,
	access: string,
	agent: string,
	granularity: string,
	start: string,
	end: string,
): string {
	return `wikipedia:pageview-total:v1:${language}:${title}:${access}:${agent}:${granularity}:${start}:${end}`;
}
