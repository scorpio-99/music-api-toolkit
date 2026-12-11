# Examples

Runnable Node.js scripts (ESM, Node 20 or later). They import the package by its public name,
`music-api-toolkit/…`, which resolves to the build in `dist/`: run `npm install` and
`npm run build` in the repository root first. The scripts are not part of the npm package.

Every script takes what it needs as arguments and prints its usage when one is missing. None
contains a key, a token or a contact address, and none reads an environment file. All of them
call the real APIs with your own credentials, paced by the library's defaults, and you are bound by
each provider's terms ([Terms you accept](../README.md#terms-you-accept)).

| Script                       | What it shows                                                                            | Arguments                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `artist-links.mjs`           | Apple Music artist id → Wikidata item, MusicBrainz id, Wikipedia titles                  | `<apple-artist-id> <contact-url-or-email> [languages]`                                         |
| `artist-biography.mjs`       | Apple Music artist id → Wikipedia biography with its credit line, and the pageview total | `<apple-artist-id> <contact-url-or-email> [languages]`                                         |
| `artist-concerts.mjs`        | Apple Music artist id → MusicBrainz id → Ticketmaster attraction → upcoming concerts     | `<apple-artist-id> <artist-name> <contact-url-or-email> <ticketmaster-api-key> [country-code]` |
| `sign-apple-music-token.mjs` | Signs an Apple Music developer token and prints it                                       | `<team-id> <key-id> <path-to-AuthKey.p8> [days]`                                               |
| `apple-music-search.mjs`     | Searches the Apple Music catalog with a developer token read from a file or stdin        | `<token-file \| -> <term> [storefront]`                                                        |

```sh
node examples/artist-links.mjs 1000000001 https://example.org/contact en,fr

node examples/sign-apple-music-token.mjs ABCDE12345 FGHIJ67890 AuthKey_FGHIJ67890.p8 1 \
  | node examples/apple-music-search.mjs - "example artist"
```

Notes:

- **The contact** is required by Wikimedia and MusicBrainz: a URL or an e-mail address where the
  operators can reach you. It is sent in the `User-Agent` header (to Wikimedia also in
  `Api-User-Agent`) and nowhere else. In an application it is readable by anyone who has the app,
  so use a role address or a project URL. The scripts send the package version as their own.
- **The Apple Music artist id** is the number at the end of an artist's Apple Music URL.
  `1000000001` above is a placeholder.
- **Keys on a command line** end up in your shell history. `apple-music-search.mjs` therefore reads
  the token from a file or from stdin; the Ticketmaster key of `artist-concerts.mjs` is an
  argument, which is acceptable for trying something out. In an application, pass credentials from
  your secret store.
- `sign-apple-music-token.mjs` prints the token to stdout and its expiry to stderr. Keep the
  `.p8` file and the token out of version control.

These scripts are unofficial examples. This project is not affiliated with, endorsed or sponsored
by Apple Inc., Ticketmaster / Live Nation, the Wikimedia Foundation or the MetaBrainz Foundation.
Apple and Apple Music are trademarks of Apple Inc., registered in the U.S. and other countries;
other names are trademarks of their respective owners.
