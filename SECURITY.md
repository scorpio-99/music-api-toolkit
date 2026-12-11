# Security

## Reporting a vulnerability

Report a vulnerability privately through GitHub's private vulnerability reporting of this
repository: the "Security" tab, then "Report a vulnerability". Do not open a public issue, pull
request or discussion with the details.

If that button is not offered, open a public issue that says only that you have a security report
and asks for a private channel. Put no details, no proof of concept and no affected version in it.

Include what you can of: the affected version, the module and the call, what an attacker controls
(a configuration value, a call argument, a provider answer), what they gain, and the smallest
script that shows it. Use a fake `fetch` and synthetic data for the script: never send a real key
or token, yours or anyone else's.

## What to expect

The project is maintained on a best-effort basis, without a guaranteed response time. A report is
acknowledged when it is read; a confirmed vulnerability is fixed in a release of the supported
version line and named in the changelog once the release is out. Say in the report whether and how
you would like to be credited.

## Supported versions

Only the latest released version receives security fixes. Before 1.0 that is the latest 0.x
release; a fix is not back-ported to an earlier minor version.

## Scope

In scope: the code of this package as published to npm (`dist/`, built from `src/`). For example:

- a credential (the Apple Music developer token, the Ticketmaster API key, a token supplier's
  answer) that reaches an error message or field, a log line, a cache key, an event passed to a
  callback, or a returned URL;
- a request, or a credential, that reaches a host other than the provider's or the configured
  `baseUrl`, or a `baseUrl` the validation should refuse and accepts;
- provider-controlled or caller-controlled input that makes a call take time out of proportion to
  its size (for example a regular expression with super-linear backtracking), or that writes to an
  object's prototype;
- a cached answer served for a different request (a cache key that leaves out a value the answer
  depends on), or a cached object that a caller can change for other callers.

Out of scope:

- the providers' services and their behaviour (outages, rate limits, their own answers);
- how an application handles its own credentials: a Ticketmaster key shipped inside an app or web
  bundle is readable by anyone who has the bundle, and an endpoint that hands out Apple Music
  developer tokens must be protected by the application (see the module pages);
- the scripts in `examples/` and the development tooling (they are not in the published package),
  except where they would leak a credential they are given;
- findings that need an attacker who already controls the process, its `fetch` or its cache.
