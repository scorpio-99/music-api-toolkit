// Wire-faithful resource types: attribute names are Apple's. Everything except `name` is
// optional because the catalog really omits it (a pre-release track has no duration, a
// storefront may have no preview). Ids are strings everywhere: song, album and artist ids are
// numeric strings today, playlist ids are `pl.…`, and nothing guarantees the rest. Every
// result is deep-frozen at run time and `readonly` in its type.
//
// Two levels of promise. An entry a client method returns at the TOP level of its result is
// checked: it has `attributes.name`, and `type` is set. An entry NESTED inside such a resource
// (a view bucket, a `tracks` relationship) is passed through as Apple sent it and is typed
// `AppleMusicNested`: nothing about it is promised beyond its `id`.
//
// The attribute interfaces list what the module reads or documents; the catalog carries more
// (an attribute Apple adds is passed through, readable with a cast). `relationships.<name>.data`
// is typed as always present: whether a relationship can arrive as `{ href }` alone is
// unverified against the live API.

/** An id as a caller may pass it. Results always carry strings. */
export type AppleMusicId = string | number;

export interface AppleMusicArtwork {
	/** A template with `{w}` and `{h}` (some carry `{c}` and `{f}`): fill it with `appleMusicArtworkUrl`. */
	readonly url: string;
	readonly width?: number;
	readonly height?: number;
	/** Colour hints, hex without `#`; per Apple documentation. */
	readonly bgColor?: string;
	/** Per Apple documentation. */
	readonly textColor1?: string;
	/** Per Apple documentation. */
	readonly textColor2?: string;
	/** Per Apple documentation. */
	readonly textColor3?: string;
	/** Per Apple documentation. */
	readonly textColor4?: string;
}

/** Inline HTML and entities included: see `appleMusicEditorialText`. `short` and `standard` are
 *  sometimes identical. */
export interface AppleMusicEditorialNotes {
	readonly short?: string;
	readonly standard?: string;
	/** Per Apple documentation. */
	readonly name?: string;
	/** Per Apple documentation. */
	readonly tagline?: string;
}

/** The catalog's "playable" marker: present on an item the catalog can play. Per Apple
 *  documentation. */
export interface AppleMusicPlayParameters {
	readonly id: string;
	readonly kind: string;
}

export type AppleMusicContentRating = 'explicit' | 'clean';

export interface AppleMusicPreviewAsset {
	/** 30 s of audio on a song; a VIDEO file on a music video. */
	readonly url: string;
	/** Music videos only, when Apple supplies a stream. */
	readonly hlsUrl?: string;
	/** Per Apple documentation. */
	readonly artwork?: AppleMusicArtwork;
}

/** A relationship entry. Identifier-only unless the relationship was named in `include` (or
 *  arrives inside a view): only then does it carry `attributes`. */
export type AppleMusicRelated<R extends { readonly id: string; readonly attributes: unknown }> = {
	readonly id: string;
	readonly type?: string;
	readonly href?: string;
} & Partial<Pick<R, 'attributes'>>;

/**
 * A resource as it arrives NESTED inside another one: an entry of a view bucket of
 * `getArtist(id, { views })` or of a `tracks` relationship. The client does not check these
 * entries. The wire leaves `type` out inside views, and a record without `attributes`, or
 * with attributes but no `name`, does occur in the catalog. Read them defensively, or use the
 * route that returns the same entries checked: `getArtistView`, `getAlbumTracks`,
 * `getPlaylistTracks`.
 */
export type AppleMusicNested<R extends { readonly type: string; readonly attributes: object }> =
	R extends unknown
		? Omit<R, 'type' | 'attributes'> & {
				readonly type?: R['type'];
				readonly attributes?: Partial<R['attributes']>;
			}
		: never;

export interface AppleMusicRelationship<T> {
	readonly data: readonly T[];
	readonly next?: string;
	readonly href?: string;
}

/** One page of a list. `next` is Apple's href for the following page, as returned. */
export interface AppleMusicPage<T> {
	readonly data: readonly T[];
	readonly next?: string;
}

/** A page of a relationship, view or track list: a list that hangs on a parent resource. */
export interface AppleMusicRelationshipPage<T> extends AppleMusicPage<T> {
	/** `true`: the route itself answered 404 — the artist, album or playlist the list hangs
	 *  on is not in this storefront — and `data` is empty for that reason. Absent for a list
	 *  that exists and is empty (an ok answer without entries, or Apple's 404 with code 40403). */
	readonly missing?: true;
}

/** The tracks of an album or a playlist, in the shape of a page: `truncated` says the list is
 *  not known to be whole — the page cap cut it, a page came back empty or was not found, or
 *  the walk refused a `next` — and `next` is then Apple's href of the first page that was not
 *  read. */
export interface AppleMusicTrackList extends AppleMusicRelationshipPage<AppleMusicTrackResource> {
	readonly truncated: boolean;
}

export interface AppleMusicSongAttributes {
	readonly name: string;
	/** The flattened credit string, NOT a list of performers: a band whose name contains a
	 *  comma or `&` cannot be told from a collaboration here. Use `include: ['artists']`. */
	readonly artistName?: string;
	/** The artist's page on Apple Music. Per Apple documentation. */
	readonly artistUrl?: string;
	readonly albumName?: string;
	/** Absent on pre-release and not yet ingested tracks. */
	readonly durationInMillis?: number;
	/** Absent or empty: no preview in this storefront. */
	readonly previews?: readonly AppleMusicPreviewAsset[];
	readonly artwork?: AppleMusicArtwork;
	/** A calendar day ('2026', '2026-03', '2026-03-14'), not an instant: see `parseAppleMusicReleaseDate`. */
	readonly releaseDate?: string;
	/** Localised; carries the catch-all "Music" as well. */
	readonly genreNames?: readonly string[];
	readonly contentRating?: AppleMusicContentRating;
	/** `…/album/<slug>/<albumId>?i=<songId>`. */
	readonly url?: string;
	/** Per Apple documentation. */
	readonly isrc?: string;
	readonly composerName?: string;
	readonly trackNumber?: number;
	readonly discNumber?: number;
	readonly hasLyrics?: boolean;
	/** Per Apple documentation. */
	readonly isAppleDigitalMaster?: boolean;
	/** Absent: not playable in this storefront. Per Apple documentation. */
	readonly playParams?: AppleMusicPlayParameters;
	/** Only with `extend: ['audioVariants']`. */
	readonly audioVariants?: readonly string[];
}

export interface AppleMusicSongResource {
	readonly id: string;
	readonly type: 'songs';
	readonly href?: string;
	readonly attributes: AppleMusicSongAttributes;
	readonly relationships?: {
		/** One entry per real performer, in credit order. */
		readonly artists?: AppleMusicRelationship<AppleMusicRelated<AppleMusicArtistResource>>;
		readonly albums?: AppleMusicRelationship<AppleMusicRelated<AppleMusicAlbumResource>>;
		/** Per Apple documentation. */
		readonly genres?: AppleMusicRelationship<AppleMusicRelated<AppleMusicGenreResource>>;
		/** Per Apple documentation. */
		readonly composers?: AppleMusicRelationship<AppleMusicRelated<AppleMusicArtistResource>>;
		/** Per Apple documentation. */
		readonly 'music-videos'?: AppleMusicRelationship<AppleMusicRelated<AppleMusicMusicVideoResource>>;
	};
}

export interface AppleMusicArtistAttributes {
	readonly name: string;
	readonly genreNames?: readonly string[];
	readonly artwork?: AppleMusicArtwork;
	/** Sparse on artists: not a usable biography source. */
	readonly editorialNotes?: AppleMusicEditorialNotes;
	readonly url?: string;
}

/** The resource each artist view lists. `full-albums` and `singles` are editorial: one
 *  representative edition per era, not the discography. `top-music-videos` is ordered by
 *  popularity and buries fresh releases. */
export interface AppleMusicArtistViewResources {
	readonly 'top-songs': AppleMusicSongResource;
	readonly 'similar-artists': AppleMusicArtistResource;
	readonly 'full-albums': AppleMusicAlbumResource;
	readonly singles: AppleMusicAlbumResource;
	readonly 'latest-release': AppleMusicAlbumResource;
	readonly 'featured-playlists': AppleMusicPlaylistResource;
	readonly 'top-music-videos': AppleMusicMusicVideoResource;
	/** Per Apple documentation. */
	readonly 'appears-on-albums': AppleMusicAlbumResource;
	/** Per Apple documentation. */
	readonly 'compilation-albums': AppleMusicAlbumResource;
	/** Per Apple documentation. */
	readonly 'live-albums': AppleMusicAlbumResource;
	/** Per Apple documentation. */
	readonly 'featured-albums': AppleMusicAlbumResource;
}

/** One view inside the `views` bucket of a single-artist fetch, as Apple sends it. */
export interface AppleMusicArtistViewBucket<T> {
	readonly data: readonly T[];
	readonly next?: string;
	/** The view's own route; `getArtistView` reads it page by page. */
	readonly href?: string;
	/** The view's display title (`'Top Songs'`), localised. */
	readonly attributes?: { readonly title?: string };
}

/** The `views` bucket of a single-artist fetch. Its entries are nested, hence unchecked (see
 *  `AppleMusicNested`); `getArtistView` returns one view with checked entries. */
export type AppleMusicArtistViews = {
	readonly [V in keyof AppleMusicArtistViewResources]?: AppleMusicArtistViewBucket<
		AppleMusicNested<AppleMusicArtistViewResources[V]>
	>;
};

/** The last four names are per Apple documentation. */
export type AppleMusicArtistViewName = keyof AppleMusicArtistViewResources;

/** The resource a view lists, from the view's name: what `getArtistView` returns. */
export type AppleMusicArtistViewItem<V extends AppleMusicArtistViewName> = AppleMusicArtistViewResources[V];

export interface AppleMusicArtistResource {
	readonly id: string;
	readonly type: 'artists';
	readonly href?: string;
	readonly attributes: AppleMusicArtistAttributes;
	readonly relationships?: {
		readonly albums?: AppleMusicRelationship<AppleMusicRelated<AppleMusicAlbumResource>>;
		/** Per Apple documentation. */
		readonly songs?: AppleMusicRelationship<AppleMusicRelated<AppleMusicSongResource>>;
		readonly 'music-videos'?: AppleMusicRelationship<AppleMusicRelated<AppleMusicMusicVideoResource>>;
		/** Per Apple documentation. */
		readonly playlists?: AppleMusicRelationship<AppleMusicRelated<AppleMusicPlaylistResource>>;
		/** Per Apple documentation. */
		readonly genres?: AppleMusicRelationship<AppleMusicRelated<AppleMusicGenreResource>>;
	};
	/** Only on a single-artist fetch that named `views`. */
	readonly views?: AppleMusicArtistViews;
}

export interface AppleMusicAlbumAttributes {
	readonly name: string;
	readonly artistName?: string;
	/** The artist's page on Apple Music. Per Apple documentation. */
	readonly artistUrl?: string;
	readonly artwork?: AppleMusicArtwork;
	/** A calendar day, not an instant; future dates are real (announced releases). */
	readonly releaseDate?: string;
	/** Unreliable alone: one- and two-track releases are uploaded with `false`. The
	 *  "- Single" name suffix and `trackCount` are the other signals. */
	readonly isSingle?: boolean;
	readonly isCompilation?: boolean;
	/** Per Apple documentation. */
	readonly isComplete?: boolean;
	readonly trackCount?: number;
	readonly recordLabel?: string;
	readonly copyright?: string;
	/** Per Apple documentation. */
	readonly upc?: string;
	readonly genreNames?: readonly string[];
	/** Only with `extend: ['editorialNotes']` on some routes. */
	readonly editorialNotes?: AppleMusicEditorialNotes;
	readonly contentRating?: AppleMusicContentRating;
	/** Per Apple documentation. */
	readonly isAppleDigitalMaster?: boolean;
	/** Absent: not playable in this storefront. Per Apple documentation. */
	readonly playParams?: AppleMusicPlayParameters;
	readonly url?: string;
}

export interface AppleMusicAlbumResource {
	readonly id: string;
	readonly type: 'albums';
	readonly href?: string;
	readonly attributes: AppleMusicAlbumAttributes;
	readonly relationships?: {
		/** Unchecked entries; `getAlbumTracks` returns them checked. */
		readonly tracks?: AppleMusicRelationship<AppleMusicNested<AppleMusicTrackResource>>;
		readonly artists?: AppleMusicRelationship<AppleMusicRelated<AppleMusicArtistResource>>;
		/** Per Apple documentation. */
		readonly genres?: AppleMusicRelationship<AppleMusicRelated<AppleMusicGenreResource>>;
	};
}

/** `tracks` of an album or playlist mixes songs and music videos in ONE array, told apart by
 *  `type`. A music video's preview is a video file: check `isAppleMusicMusicVideoTrack` before handing
 *  an entry to an audio player. */
export type AppleMusicTrackResource = AppleMusicSongResource | AppleMusicMusicVideoResource;

export interface AppleMusicPlaylistAttributes {
	readonly name: string;
	readonly curatorName?: string;
	/** Inline HTML and entities included: see `appleMusicEditorialText`. */
	readonly description?: { readonly short?: string; readonly standard?: string };
	readonly artwork?: AppleMusicArtwork;
	readonly url?: string;
	/** Per Apple documentation. */
	readonly playlistType?: string;
	/** A full ISO date-time (unlike `releaseDate`). */
	readonly lastModifiedDate?: string;
	/** Absent: not playable in this storefront. Per Apple documentation. */
	readonly playParams?: AppleMusicPlayParameters;
}

export interface AppleMusicPlaylistResource {
	/** Of the form `pl.…`. */
	readonly id: string;
	readonly type: 'playlists';
	readonly href?: string;
	readonly attributes: AppleMusicPlaylistAttributes;
	readonly relationships?: {
		/** Unchecked entries; `getPlaylistTracks` returns them checked. */
		readonly tracks?: AppleMusicRelationship<AppleMusicNested<AppleMusicTrackResource>>;
		/** Per Apple documentation. */
		readonly curator?: AppleMusicRelationship<{
			readonly id: string;
			readonly type?: string;
			readonly href?: string;
		}>;
	};
}

/** No lyrics flag, no audio variants, no disc position on a music video; label, ℗ line and
 *  composer come with `include: ['albums', 'songs']`. A collaboration's video appears under
 *  every participant with the same id. */
export interface AppleMusicMusicVideoAttributes {
	readonly name: string;
	readonly artistName?: string;
	/** The artist's page on Apple Music. Per Apple documentation. */
	readonly artistUrl?: string;
	readonly albumName?: string;
	readonly durationInMillis?: number;
	readonly releaseDate?: string;
	readonly genreNames?: readonly string[];
	readonly contentRating?: AppleMusicContentRating;
	readonly editorialNotes?: AppleMusicEditorialNotes;
	/** Landscape: `width / height` is the aspect ratio. */
	readonly artwork?: AppleMusicArtwork;
	/** A VIDEO preview, with `hlsUrl` when Apple supplies a stream. */
	readonly previews?: readonly AppleMusicPreviewAsset[];
	readonly url?: string;
	/** Per Apple documentation. */
	readonly isrc?: string;
	readonly has4K?: boolean;
	readonly hasHDR?: boolean;
	/** Per Apple documentation. */
	readonly trackNumber?: number;
	/** Per Apple documentation. */
	readonly isAppleDigitalMaster?: boolean;
	/** Absent: not playable in this storefront. Per Apple documentation. */
	readonly playParams?: AppleMusicPlayParameters;
}

export interface AppleMusicMusicVideoResource {
	readonly id: string;
	readonly type: 'music-videos';
	readonly href?: string;
	readonly attributes: AppleMusicMusicVideoAttributes;
	readonly relationships?: {
		readonly albums?: AppleMusicRelationship<AppleMusicRelated<AppleMusicAlbumResource>>;
		readonly songs?: AppleMusicRelationship<AppleMusicRelated<AppleMusicSongResource>>;
		/** Per Apple documentation. */
		readonly artists?: AppleMusicRelationship<AppleMusicRelated<AppleMusicArtistResource>>;
		/** Per Apple documentation. */
		readonly genres?: AppleMusicRelationship<AppleMusicRelated<AppleMusicGenreResource>>;
	};
}

/** Names are localised by storefront and language. The SET of genres differs per storefront,
 *  the ids do not. */
export interface AppleMusicGenreResource {
	readonly id: string;
	readonly type: 'genres';
	readonly href?: string;
	readonly attributes: {
		readonly name: string;
		readonly parentId?: string;
		readonly parentName?: string;
	};
}

/** The endpoint and every attribute: per Apple documentation. */
export interface AppleMusicStorefrontResource {
	/** The two-letter storefront code. */
	readonly id: string;
	readonly type: 'storefronts';
	readonly href?: string;
	readonly attributes: {
		readonly name: string;
		readonly defaultLanguageTag?: string;
		/** The tags `language` may take on this storefront; any other is silently ignored. */
		readonly supportedLanguageTags?: readonly string[];
		readonly explicitContentPolicy?: string;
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
	readonly artists: AppleMusicPage<AppleMusicArtistResource>;
	readonly albums: AppleMusicPage<AppleMusicAlbumResource>;
	readonly songs: AppleMusicPage<AppleMusicSongResource>;
	readonly playlists: AppleMusicPage<AppleMusicPlaylistResource>;
	/** Wire key `music-videos`. */
	readonly musicVideos: AppleMusicPage<AppleMusicMusicVideoResource>;
}

export type AppleMusicSearchSuggestion =
	| { readonly kind: 'terms'; readonly searchTerm: string; readonly displayTerm: string }
	| { readonly kind: 'topResults'; readonly content: AppleMusicCatalogResource };

export interface AppleMusicChart<T> {
	/** The chart's id, e.g. `most-played`. */
	readonly chart: string;
	readonly name?: string;
	readonly data: readonly T[];
	readonly next?: string;
}

export interface AppleMusicChartResults {
	readonly songs: readonly AppleMusicChart<AppleMusicSongResource>[];
	readonly albums: readonly AppleMusicChart<AppleMusicAlbumResource>[];
	/** Wire key `music-videos`. */
	readonly musicVideos: readonly AppleMusicChart<AppleMusicMusicVideoResource>[];
	readonly playlists: readonly AppleMusicChart<AppleMusicPlaylistResource>[];
	/** Only with `with: ['dailyGlobalTopCharts']`: "Top 100: <country>" playlists. */
	readonly dailyGlobalTopCharts?: readonly AppleMusicChart<AppleMusicPlaylistResource>[];
	/** Only with `with: ['cityCharts']`: "Top 25: <city>" playlists. */
	readonly cityCharts?: readonly AppleMusicChart<AppleMusicPlaylistResource>[];
}

export interface AppleMusicPreview {
	readonly id: string;
	readonly type: 'songs' | 'music-videos';
	/** 30 s of audio (songs) or the video preview file (music videos). */
	readonly url: string;
	/** Music videos only. */
	readonly hlsUrl?: string;
	/** The item's page on Apple Music: the link Apple's App Review Guidelines (5.2.5 / 4.5.2, as
	 *  read on 2026-12-09; they govern App Store submissions) ask to show beside a preview. */
	readonly appleMusicUrl?: string;
	readonly name: string;
	readonly artistName: string;
	readonly artwork?: AppleMusicArtwork;
}
