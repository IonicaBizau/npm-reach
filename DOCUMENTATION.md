## Documentation

You can see below the API reference of this module.

### Http <sup><small><kbd>class</kbd></small></sup>

JSON-over-HTTP client with:
 - per-host concurrency limits
 - on-disk cache (TTL)
 - retries with exponential backoff on network errors / 5xx
 - rate-limit awareness (X-RateLimit-* headers, 429, Retry-After)
 - live stats for the progress UI

### `pausedHosts()` <sup><small><kbd>method</kbd></small></sup>

Hosts that are currently paused because of rate limiting: [{ host, resumeAt }]

### `getJson()` <sup><small><kbd>method</kbd></small></sup>

GET a JSON document. Returns the parsed body, or null on 404 (when allow404).

### `createLimiter()` <sup><small><kbd>function</kbd></small></sup>

Minimal p-limit: run(fn) queues fn and resolves with its result.

### `forEachConcurrent()` <sup><small><kbd>function</kbd></small></sup>

Run worker over items with bounded concurrency. Stops scheduling when shouldStop() is true.

### `githubRepoFromUrl()` <sup><small><kbd>function</kbd></small></sup>

Extract "owner/repo" from a GitHub repository URL in any of npm's many formats.

### `parseInput()` <sup><small><kbd>function</kbd></small></sup>

Parse CLI input: "user"               -> { user } "user/pkg"           -> { user, pkg } "user/@scope/pkg"    -> { user, pkg: "@scope/pkg" } "@scope/pkg"         -> { pkg: "@scope/pkg" }

### Progress <sup><small><kbd>class</kbd></small></sup>

Live progress display on stderr. On a TTY it redraws a status block about 10 times a second; otherwise it prints a status line every few seconds.

### `print()` <sup><small><kbd>method</kbd></small></sup>

Print a permanent line above the live block.

### `dependentPackages()` <sup><small><kbd>function</kbd></small></sup>

Packages whose latest version depends on `name`, ordered by downloads (desc). Returns { items, truncated }, where truncated means there may be more than `limit`.

### `repoUsage()` <sup><small><kbd>function</kbd></small></sup>

Summary: how many repos ecosyste.ms knows to depend on `name`.

### `repoDependencies()` <sup><small><kbd>function</kbd></small></sup>

Repositories whose manifests or lockfiles mention `name`. The list is unsorted, so this is a sample of `pages` pages. Rows include direct/transitive and kind.

### `latestManifest()` <sup><small><kbd>function</kbd></small></sup>

The manifest of the package's `latest` dist-tag. It is small and has dependencies, peerDependencies, maintainers and repository. It is the source of truth that the index data is checked against.

### `searchMaintainerPackages()` <sup><small><kbd>function</kbd></small></sup>

All packages a user maintains, via the npm search API (max 250 per page).

### `findEdge()` <sup><small><kbd>function</kbd></small></sup>

Determine how `manifest` depends on `dep`. Returns { kind, range } or null. Handles npm aliases ("x": "npm:dep@^1").

### `crawlDependents()` <sup><small><kbd>function</kbd></small></sup>

Breadth-first crawl of reverse dependencies.

`source` is an adapter (so it can be faked in tests): dependents(name, { kind, limit }) -> { items: NormalizedPackage[], truncated } latest(name)                      -> npm manifest of the latest version, or null

Each candidate dependent from the index is VERIFIED against its npm `latest` manifest, so stale index entries are dropped. devDependency edges are recorded but never followed, because consumers never install them.

### `finalizeGraph()` <sup><small><kbd>function</kbd></small></sup>

Compute chains and the set of target packages each dependent reaches.

### `loadCompanies()` <sup><small><kbd>function</kbd></small></sup>

Load the built-in company list, plus an optional user file (same shape) that extends or overrides it.

### `packageSignals()` <sup><small><kbd>function</kbd></small></sup>

Find the signals that tie one dependent package to a known company. Returns [{ company, confidence, signal }].

### `detectCompanies()` <sup><small><kbd>function</kbd></small></sup>

Group graph nodes, repos and code-search hits by company.

Returns: companies: known companies (from companies.json) with their usages notableOrgs: GitHub organizations not in the list but popular enough to call out

### `isTestPath()` <sup><small><kbd>function</kbd></small></sup>

Manifests in test fixtures, examples or demos show usage, but weaker usage.

### `codeSearch()` <sup><small><kbd>function</kbd></small></sup>

Optional GitHub code search: does a known company's GitHub org mention the package in a package.json? Needs a token (GITHUB_TOKEN or GH_TOKEN).

The code search API allows about 10 requests per minute, so org qualifiers are batched into one query (GitHub ORs repeated org: qualifiers, and queries are limited to 256 characters) and requests are spaced out.

### `buildReport()` <sup><small><kbd>function</kbd></small></sup>

Build the report object. The JSON file is this object, and the Markdown file is rendered from it.

