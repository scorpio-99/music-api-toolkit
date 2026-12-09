# Contributing

Issues and pull requests are welcome. The project is maintained on a best-effort basis:
there is no guaranteed response time.

- By contributing you agree that your contribution is licensed under the MIT licence of this
  repository.
- Run `npm install`, then `npm run check` (lint, format check, type check, tests, build, a type check of
  the built declarations) before you open a
  pull request. `npm run format` applies the code style.
- Tests never touch the network: inject a fake `fetch` and use synthetic fixtures.
- The library has no runtime dependencies. Please keep it that way.
