import type { AppleMusicChartsOptions } from './options';
import { assertCount, stampList } from './paging';
import type { Transport } from './transport';
import type {
	AppleMusicAlbumResource,
	AppleMusicChart,
	AppleMusicChartResults,
	AppleMusicMusicVideoResource,
	AppleMusicPlaylistResource,
	AppleMusicSongResource,
} from './types';

export interface ChartsMethods {
	/**
	 * `/charts`. `include` is ignored by this endpoint: for the performers or albums of chart
	 * songs, pass their ids to `getSongs`. Album charts mix in singles. An answer in which
	 * every requested type is empty is returned but not stored: a top-N without rows is a
	 * partial answer, not a state of the chart.
	 *
	 * The requests the API refuses with 400 (thrown as `AppleMusicError`): `types=artists`,
	 * `chart=most-recent`, and a `genre` the storefront does not carry. How deep `limit` may
	 * go is on `AppleMusicChartsOptions.limit`.
	 */
	getCharts(options: AppleMusicChartsOptions): Promise<AppleMusicChartResults>;
}

function bucketsOf(
	envelope: unknown,
	key: string,
): { chart?: unknown; name?: unknown; data?: unknown; next?: unknown }[] {
	const bucket = (envelope as { results?: Record<string, unknown> } | null)?.results?.[key];
	return Array.isArray(bucket) ? (bucket as { data?: unknown }[]) : [];
}

function chartsOf<T extends { type: string }>(
	envelope: unknown,
	key: string,
	type: T['type'],
	transport: Transport,
): AppleMusicChart<T>[] {
	const charts: AppleMusicChart<T>[] = [];
	for (const bucket of bucketsOf(envelope, key)) {
		// A bucket without its id cannot be told from another chart of the same type.
		if (typeof bucket.chart !== 'string' || bucket.chart === '') {
			transport.logger.debug('apple-music: dropped a chart without an id', { type: key });
			continue;
		}
		const chart: AppleMusicChart<T> = {
			chart: bucket.chart,
			data: stampList<T>(bucket.data, type, transport.logger),
		};
		if (typeof bucket.name === 'string') chart.name = bucket.name;
		if (typeof bucket.next === 'string') chart.next = bucket.next;
		charts.push(chart);
	}
	return charts;
}

export function createChartsMethods(transport: Transport): ChartsMethods {
	async function getCharts(options: AppleMusicChartsOptions): Promise<AppleMusicChartResults> {
		const types = options?.types;
		if (!Array.isArray(types) || types.length === 0) {
			throw new TypeError('apple-music: `types` is required for charts and must not be empty.');
		}
		const requested = types as AppleMusicChartsOptions['types'];
		assertCount('limit', options.limit, 1);
		assertCount('offset', options.offset, 0);
		const envelope = await transport.get({
			path: '/charts',
			query: {
				types: requested,
				genre: options.genre,
				chart: options.chart,
				with: options.with,
				limit: options.limit,
				offset: options.offset,
			},
			options,
			ttlMs: transport.ttl.chartsMs,
			expect: 'results',
			shouldStore: (answer) =>
				requested.some((type) =>
					bucketsOf(answer, type).some(
						(bucket) => Array.isArray(bucket.data) && bucket.data.length > 0,
					),
				),
		});

		const results: AppleMusicChartResults = {
			songs: chartsOf<AppleMusicSongResource>(envelope, 'songs', 'songs', transport),
			albums: chartsOf<AppleMusicAlbumResource>(envelope, 'albums', 'albums', transport),
			musicVideos: chartsOf<AppleMusicMusicVideoResource>(
				envelope,
				'music-videos',
				'music-videos',
				transport,
			),
			playlists: chartsOf<AppleMusicPlaylistResource>(envelope, 'playlists', 'playlists', transport),
		};
		for (const extra of ['dailyGlobalTopCharts', 'cityCharts'] as const) {
			if (options.with?.includes(extra)) {
				results[extra] = chartsOf<AppleMusicPlaylistResource>(
					envelope,
					extra,
					'playlists',
					transport,
				);
			}
		}
		return results;
	}

	return { getCharts };
}
