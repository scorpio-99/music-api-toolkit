# Contributing

Issues and pull requests are welcome. The project is maintained on a best-effort basis: there is
no guaranteed response time. Report a vulnerability as [SECURITY.md](SECURITY.md) says, not in an
issue.

By contributing you agree that your contribution is licensed under the MIT licence of this
repository.

## Setting up

- Node.js 20.19 or later on the 20 line, 22.13 or later on the 22 line, or 24 and later (the
  floor of the development tools; the package itself runs on Node 20 and later).
- `npm install`, then `npm run check` before you open a pull request. It runs, in order: lint,
  the format check, both type checks, the tests, the build, a type check of the built
  declarations, a check of the packed package and the docs check (every `ts` block of the README
  and of `docs/` compiles against the build, and every page's "Exports" list is complete).
  `npm run format` applies the code style.
- One module's tests: `npx vitest run test/wikidata` (any path or file name works).

## Rules

- Tests never touch the network: inject a fake `fetch` and use synthetic fixtures (invented ids,
  names and hosts; no recorded provider answer).
- The library has no runtime dependencies. Please keep it that way.
- A change to public behaviour, a name, an option or a default comes with its documentation in the
  same pull request: the module's page in `docs/` (including its "Exports" list), the README where
  it is mentioned there, and an entry under "Unreleased" in [CHANGELOG.md](CHANGELOG.md). An
  "Exports" entry lists its names on the first line of its bullet (``- `Name`, `Other`: …``).
- Comments state the constraint behind the code, not its history.
- A new export follows the naming rule in the README ("Modules"): provider in every name,
  `create<Provider>Client`, `<provider><Thing>` for a helper that gives a value,
  `<verb><Provider><Thing>` for one that does something, `is…` for a guard or test,
  `<PROVIDER>_<NAME>` for a constant. Every exported name is unique package-wide.
- Nothing in the repository names an application, a host or a person: examples use placeholders
  such as `example.org`.
