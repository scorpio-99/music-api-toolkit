// Wire-faithful resource types: attribute names are Apple's. Everything except `name` is
// optional because the catalog really omits it (a pre-release track has no duration, a
// storefront may have no preview). Ids are strings everywhere: song, album and artist ids are
// numeric strings today, playlist ids are `pl.…`, and nothing guarantees the rest.

/** An id as a caller may pass it. Results always carry strings. */
export type AppleMusicId = string | number;

export interface AppleMusicArtwork {
	/** A template with `{w}` and `{h}` (some carry `{f}`): fill it with `artworkUrl`. */
	url: string;
	width?: number;
	height?: number;
	/** Colour hints, hex without `#`; per Apple documentation. */
	bgColor?: string;
	/** Per Apple documentation. */
	textColor1?: string;
	/** Per Apple documentation. */
	textColor2?: string;
	/** Per Apple documentation. */
	textColor3?: string;
	/** Per Apple documentation. */
	textColor4?: string;
}

/** Inline HTML and entities included: see `editorialText`. `short` and `standard` are
 *  sometimes identical. */
export interface AppleMusicEditorialNotes {
	short?: string;
	standard?: string;
	/** Per Apple documentation. */
	name?: string;
	/** Per Apple documentation. */
	tagline?: string;
}

export type AppleMusicContentRating = 'explicit' | 'clean';

export interface AppleMusicPreviewAsset {
	/** 30 s of audio on a song; a VIDEO file on a music video. */
	url: string;
	/** Music videos only, when Apple supplies a stream. */
	hlsUrl?: string;
	/** Per Apple documentation. */
	artwork?: AppleMusicArtwork;
}

/** A relationship entry. Identifier-only unless the relationship was named in `include` (or
 *  arrives inside a view): only then does it carry `attributes`. */
export type AppleMusicRelated<R extends { id: string; attributes: unknown }> = {
	id: string;
	type?: string;
	href?: string;
} & Partial<Pick<R, 'attributes'>>;

export interface AppleMusicRelationship<T> {
	data: T[];
	next?: string;
	href?: string;
}

/** One page of a list. `next` is Apple's href for the following page, as returned. */
export interface AppleMusicPage<T> {
	data: T[];
	next?: string;
}

export interface AppleMusicSongAttributes {
	name: string;
	/** The flattened credit string, NOT a list of performers: a band whose name contains a
	 *  comma or `&` cannot be told from a collaboration here. Use `include: ['artists']`. */
	artistName?: string;
	albumName?: string;
	/** Absent on pre-release and not yet ingested tracks. */
	durationInMillis?: number;
	/** Absent or empty: no preview in this storefront. */
	previews?: AppleMusicPreviewAsset[];
	artwork?: AppleMusicArtwork;
	/** A calendar day ('2026', '2026-03', '2026-03-14'), not an instant: see `parseReleaseDate`. */
	releaseDate?: string;
	/** Localised; carries the catch-all "Music" as well. */
	genreNames?: string[];
	contentRating?: AppleMusicContentRating;
	/** `…/album/<slug>/<albumId>?i=<songId>`. */
	url?: string;
	/** Per Apple documentation. */
	isrc?: string;
	composerName?: string;
	trackNumber?: number;
	discNumber?: number;
	hasLyrics?: boolean;
	/** Only with `extend: ['audioVariants']`. */
	audioVariants?: string[];
}

export interface AppleMusicSongResource {
	id: string;
	type: 'songs';
	href?: string;
	attributes: AppleMusicSongAttributes;
	relationships?: {
		/** One entry per real performer, in credit order. */
		artists?: AppleMusicRelationship<AppleMusicRelated<AppleMusicArtistResource>>;
		albums?: AppleMusicRelationship<AppleMusicRelated<AppleMusicAlbumResource>>;
		/** Per Apple documentation. */
		genres?: AppleMusicRelationship<AppleMusicRelated<AppleMusicGenreResource>>;
		/** Per Apple documentation. */
		composers?: AppleMusicRelationship<AppleMusicRelated<AppleMusicArtistResource>>;
		/** Per Apple documentation. */
		'music-videos'?: AppleMusicRelationship<AppleMusicRelated<AppleMusicMusicVideoResource>>;
	};
}

export interface AppleMusicArtistAttributes {
	name: string;
	genreNames?: string[];
	artwork?: AppleMusicArtwork;
	/** Sparse on artists: not a usable biography source. */
	editorialNotes?: AppleMusicEditorialNotes;
	url?: string;
}

/** `full-albums` and `singles` are editorial: one representative edition per era, not the
 *  discography. `top-music-videos` is ordered by popularity and buries fresh releases. */
export interface AppleMusicArtistViews {
	'top-songs'?: AppleMusicPage<AppleMusicSongResource>;
	'similar-artists'?: AppleMusicPage<AppleMusicArtistResource>;
	'full-albums'?: AppleMusicPage<AppleMusicAlbumResource>;
	singles?: AppleMusicPage<AppleMusicAlbumResource>;
	'latest-release'?: AppleMusicPage<AppleMusicAlbumResource>;
	'featured-playlists'?: AppleMusicPage<AppleMusicPlaylistResource>;
	'top-music-videos'?: AppleMusicPage<AppleMusicMusicVideoResource>;
	/** Per Apple documentation. */
	'appears-on-albums'?: AppleMusicPage<AppleMusicAlbumResource>;
	/** Per Apple documentation. */
	'compilation-albums'?: AppleMusicPage<AppleMusicAlbumResource>;
	/** Per Apple documentation. */
	'live-albums'?: AppleMusicPage<AppleMusicAlbumResource>;
	/** Per Apple documentation. */
	'featured-albums'?: AppleMusicPage<AppleMusicAlbumResource>;
}

/** The last four names are per Apple documentation. */
export type AppleMusicArtistViewName = keyof AppleMusicArtistViews;

/** The resource a view lists, from the view's name. */
export type AppleMusicArtistViewItem<V extends AppleMusicArtistViewName> =
	NonNullable<AppleMusicArtistViews[V]> extends AppleMusicPage<infer T> ? T : never;

export interface AppleMusicArtistResource {
	id: string;
	type: 'artists';
	href?: string;
	attributes: AppleMusicArtistAttributes;
	relationships?: {
		albums?: AppleMusicRelationship<AppleMusicRelated<AppleMusicAlbumResource>>;
		/** Per Apple documentation. */
		songs?: AppleMusicRelationship<AppleMusicRelated<AppleMusicSongResource>>;
		'music-videos'?: AppleMusicRelationship<AppleMusicRelated<AppleMusicMusicVideoResource>>;
		/** Per Apple documentation. */
		playlists?: AppleMusicRelationship<AppleMusicRelated<AppleMusicPlaylistResource>>;
		/** Per Apple documentation. */
		genres?: AppleMusicRelationship<AppleMusicRelated<AppleMusicGenreResource>>;
	};
	/** Only on a single-artist fetch that named `views`. */
	views?: AppleMusicArtistViews;
}

export interface AppleMusicAlbumAttributes {
	name: string;
	artistName?: string;
	artwork?: AppleMusicArtwork;
	/** A calendar day, not an instant; future dates are real (announced releases). */
	releaseDate?: string;
	/** Unreliable alone: one- and two-track releases are uploaded with `false`. The
	 *  "- Single" name suffix and `trackCount` are the other signals. */
	isSingle?: boolean;
	isCompilation?: boolean;
	/** Per Apple documentation. */
	isComplete?: boolean;
	trackCount?: number;
	recordLabel?: string;
	copyright?: string;
	/** Per Apple documentation. */
	upc?: string;
	genreNames?: string[];
	/** Only with `extend: ['editorialNotes']` on some routes. */
	editorialNotes?: AppleMusicEditorialNotes;
	contentRating?: AppleMusicContentRating;
	url?: string;
}

export interface AppleMusicAlbumResource {
	id: string;
	type: 'albums';
	href?: string;
	attributes: AppleMusicAlbumAttributes;
	relationships?: {
		tracks?: AppleMusicRelationship<AppleMusicTrackResource>;
		artists?: AppleMusicRelationship<AppleMusicRelated<AppleMusicArtistResource>>;
		/** Per Apple documentation. */
		genres?: AppleMusicRelationship<AppleMusicRelated<AppleMusicGenreResource>>;
	};
}

/** `tracks` of an album or playlist mixes songs and music videos in ONE array, told apart by
 *  `type`. A music video's preview is a video file: check `isMusicVideoTrack` before handing
 *  an entry to an audio player. */
export type AppleMusicTrackResource = AppleMusicSongResource | AppleMusicMusicVideoResource;

export interface AppleMusicPlaylistAttributes {
	name: string;
	curatorName?: string;
	/** Inline HTML and entities included: see `editorialText`. */
	description?: { short?: string; standard?: string };
	artwork?: AppleMusicArtwork;
	url?: string;
	/** Per Apple documentation. */
	playlistType?: string;
	/** A full ISO date-time (unlike `releaseDate`). */
	lastModifiedDate?: string;
}

export interface AppleMusicPlaylistResource {
	/** Of the form `pl.…`. */
	id: string;
	type: 'playlists';
	href?: string;
	attributes: AppleMusicPlaylistAttributes;
	relationships?: {
		tracks?: AppleMusicRelationship<AppleMusicTrackResource>;
		/** Per Apple documentation. */
		curator?: AppleMusicRelationship<{ id: string; type?: string; href?: string }>;
	};
}

/** No lyrics flag, no audio variants, no disc position on a music video; label, ℗ line and
 *  composer come with `include: ['albums', 'songs']`. A collaboration's video appears under
 *  every participant with the same id. */
export interface AppleMusicMusicVideoAttributes {
	name: string;
	artistName?: string;
	albumName?: string;
	durationInMillis?: number;
	releaseDate?: string;
	genreNames?: string[];
	contentRating?: AppleMusicContentRating;
	editorialNotes?: AppleMusicEditorialNotes;
	/** Landscape: `width / height` is the aspect ratio. */
	artwork?: AppleMusicArtwork;
	/** A VIDEO preview, with `hlsUrl` when Apple supplies a stream. */
	previews?: AppleMusicPreviewAsset[];
	url?: string;
	/** Per Apple documentation. */
	isrc?: string;
	has4K?: boolean;
	hasHDR?: boolean;
	/** Per Apple documentation. */
	trackNumber?: number;
}

export interface AppleMusicMusicVideoResource {
	id: string;
	type: 'music-videos';
	href?: string;
	attributes: AppleMusicMusicVideoAttributes;
	relationships?: {
		albums?: AppleMusicRelationship<AppleMusicRelated<AppleMusicAlbumResource>>;
		songs?: AppleMusicRelationship<AppleMusicRelated<AppleMusicSongResource>>;
		/** Per Apple documentation. */
		artists?: AppleMusicRelationship<AppleMusicRelated<AppleMusicArtistResource>>;
		/** Per Apple documentation. */
		genres?: AppleMusicRelationship<AppleMusicRelated<AppleMusicGenreResource>>;
	};
}

/** Names are localised by storefront and language. The SET of genres differs per storefront,
 *  the ids do not. */
export interface AppleMusicGenreResource {
	id: string;
	type: 'genres';
	href?: string;
	attributes: { name: string; parentId?: string; parentName?: string };
}

/** The endpoint and every attribute: per Apple documentation. */
export interface AppleMusicStorefrontResource {
	/** The two-letter storefront code. */
	id: string;
	type: 'storefronts';
	href?: string;
	attributes: {
		name: string;
		defaultLanguageTag?: string;
		/** The tags `language` may take on this storefront; any other is silently ignored. */
		supportedLanguageTags?: string[];
		explicitContentPolicy?: string;
	};
}

export type AppleMusicCatalogResource =
	| AppleMusicArtistResource
	| AppleMusicAlbumResource
	| AppleMusicSongResource
	| AppleMusicPlaylistResource
	| AppleMusicMusicVideoResource;

/** A type that was not requested or had no hits is `{ data: [] }`. */
export interface AppleMusicSearchResults {
	artists: AppleMusicPage<AppleMusicArtistResource>;
	albums: AppleMusicPage<AppleMusicAlbumResource>;
	songs: AppleMusicPage<AppleMusicSongResource>;
	playlists: AppleMusicPage<AppleMusicPlaylistResource>;
	/** Wire key `music-videos`. */
	musicVideos: AppleMusicPage<AppleMusicMusicVideoResource>;
}

export type AppleMusicSearchSuggestion =
	| { kind: 'terms'; searchTerm: string; displayTerm: string }
	| { kind: 'topResults'; content: AppleMusicCatalogResource };

export interface AppleMusicChart<T> {
	/** The chart's id, e.g. `most-played`. */
	chart: string;
	name?: string;
	data: T[];
	next?: string;
}

export interface AppleMusicChartResults {
	songs: AppleMusicChart<AppleMusicSongResource>[];
	albums: AppleMusicChart<AppleMusicAlbumResource>[];
	/** Wire key `music-videos`. */
	musicVideos: AppleMusicChart<AppleMusicMusicVideoResource>[];
	playlists: AppleMusicChart<AppleMusicPlaylistResource>[];
	/** Only with `with: ['dailyGlobalTopCharts']`: "Top 100: <country>" playlists. */
	dailyGlobalTopCharts?: AppleMusicChart<AppleMusicPlaylistResource>[];
	/** Only with `with: ['cityCharts']`: "Top 25: <city>" playlists. */
	cityCharts?: AppleMusicChart<AppleMusicPlaylistResource>[];
}

export interface AppleMusicPreview {
	id: string;
	type: 'songs' | 'music-videos';
	/** 30 s of audio (songs) or the video preview file (music videos). */
	url: string;
	/** Music videos only. */
	hlsUrl?: string;
	/** The item's page on Apple Music. Apple's terms want a preview to link there. */
	appleMusicUrl?: string;
	name: string;
	artistName: string;
	artwork?: AppleMusicArtwork;
}
