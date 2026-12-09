// Every module is re-exported with `export *`, so each exported identifier must be unique
// package-wide: a name declared by two modules is silently dropped from this entry point.
export * from './core/index';
export * from './wikimedia/index';
export * from './wikidata/index';
export * from './wikipedia/index';
export * from './musicbrainz/index';
export * from './identity/index';
export * from './apple-music/index';
export * from './ticketmaster/index';
