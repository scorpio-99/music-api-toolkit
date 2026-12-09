# Examples

Runnable Node.js scripts (ESM, Node 20 or later). They import the package by its public name,
`music-api-toolkit/…`, which resolves to the build in `dist/`: run `npm install` and
`npm run build` in the repository root first.

Every script takes what it needs as arguments and prints its usage when one is missing. None
contains a key, a token or a contact address, and none reads an environment file. All of them
call the real APIs with your own credentials, within the limits the library enforces.

| Script                       | What it shows                                                                            | Arguments                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `artist-links.mjs`           | Apple Music artist id → Wikidata item, MusicBrainz id, Wikipedia titles                  | `<apple-artist-id> <contact-url-or-email> [languages]`                                         |
| `artist-biography.mjs`       | Apple Music artist id → Wikipedia biography with its credit line, and the pageview total | `<apple-artist-id> <contact-url-or-email> [languages]`                                         |
| `artist-concerts.mjs`        | Apple Music artist id → MusicBrainz id → Ticketmaster attraction → upcoming concerts     | `<apple-artist-id> <artist-name> <contact-url-or-email> <ticketmaster-api-key> [country-code]` |
| `sign-apple-music-token.mjs` | Signs an Apple Music developer token and prints it                                       | `<team-id> <key-id> <path-to-AuthKey.p8> [days]`                                               |
| `apple-music-search.mjs`     | Searches the Apple Music catalog with a developer token                                  | `<developer-token> <term> [storefront]`                                                        |

```sh
node examples/artist-links.mjs 1000000001 https://example.org/contact en,fr
```

Notes:

- **The contact** is required by Wikimedia and MusicBrainz: a URL or an e-mail address where the
  operators can reach you. It is sent in the `User-Agent` header and nowhere else.
- **The Apple Music artist id** is the number at the end of an artist's Apple Music URL.
- **Keys and tokens on a command line** end up in your shell history. That is acceptable for
  trying something out; in an application, pass them from your secret store.
- `sign-apple-music-token.mjs` prints the token to stdout and its expiry to stderr. Keep the
  `.p8` file and the token out of version control.
- `eslint.config.mjs` in this directory only tells the repository's linter that these files are
  plain JavaScript scripts; it is not part of the examples.
