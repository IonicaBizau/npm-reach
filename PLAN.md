# Plan: `npm-reach` — who depends on a user's (or a package's) npm packages

## Goal

```
npm-reach <username>            # all packages maintained by <username>
npm-reach <username>/<package>  # a single package (scoped: <username>/@scope/pkg also accepted)
```

Output:
1. Every **npm user** whose packages depend on the target package(s), **directly or transitively**.
2. **Companies** among those users, plus GitHub orgs whose repos use the packages, highlighted, with **how** they use them
   (which package or repo, direct or transitive, runtime or dev, the dependency chain).
3. `report.md` and `report.json`.
4. Live progress in the terminal.

---

## 1. Getting dependents right (the hard part)

### What does not work anymore (checked 2026-11-16)
| Source | Status |
|---|---|
| `registry.npmjs.org/-/_view/dependedUpon` (old CouchDB view) | **404**, removed |
| `npmjs.com/browse/depended/<pkg>` (scraping) | **403**, blocked |
| npmjs.com "Dependents" tab | count only, HTML, not usable as a list |
| `registry.npmjs.org/-/v1/search` → `dependents` field | **count only** (e.g. `gry` → 18) |

### Sources that do work, and what they actually mean
| Source | Gives | Caveat |
|---|---|---|
| **ecosyste.ms packages API**<br>`packages.ecosyste.ms/api/v1/registries/npmjs.org/packages/{name}/dependent_packages?page=N&per_page=100` | **List** of npm packages that directly depend on it, with maintainers, downloads, repo | Direct only. Index lags npm by days to weeks. Rate-limited, so send a polite User-Agent and cache everything. |
| **ecosyste.ms repos usage API**<br>`repos.ecosyste.ms/api/v1/usage/npm/{name}/dependencies?page=N` | **GitHub repos** that use it, with `direct: true/false` (from lockfiles), `kind` (runtime/development), `owner` | Best signal for **companies**: most companies use packages in apps, not in published packages. |
| **deps.dev API**<br>`api.deps.dev/v3alpha/systems/npm/packages/{name}/versions/{v}:dependents` | `directDependentCount`, `indirectDependentCount` | **Counts only, and per version.** `gry@6.1.1` → 2 direct, while ecosyste.ms says 21 packages across all versions. Use only as a cross-check. |
| **deps.dev BigQuery** (`bigquery-public-data.deps_dev_v1.Dependents`) | Full **direct and transitive** dependent list, resolved | Needs a GCP project. Queries cost money (TBs scanned). Optional `--source bigquery` backend. |
| **npm replicate/changes feed** (build your own reverse index) | Ground truth | Millions of packuments, hours to sync. Only worth it if this becomes a service. Out of scope for v1. |

**How ecosyste.ms computes dependents** (checked in its source, `ecosyste-ms/packages`):
- It finds package names from three places: a GitHub list of all npm package names (`nice-registry/all-the-package-names`), the npm RSS feed, and its own watcher (`npm.ecosyste.ms/recent`). It then fetches each packument from `registry.npmjs.org`.
- For every version it stores `dependencies` (as runtime), `devDependencies` (as Development) and `optionalDependencies`. It does **not store `peerDependencies`**, so a package that lists ours only as a peer dependency is invisible to it.
- "Dependents" are a reverse query on its own database. The `dependent_packages` endpoint returns packages whose **latest** version depends on ours, unless `?latest=false` is passed. The `dependent_packages_count` field counts packages where **any** version does, so the list and the count measure different things.
- The endpoint accepts `kind=runtime|Development|Optional`, `min_downloads`, `sort` and `order`. Pagination has no total count.

The three numbers for `gry` disagree (deps.dev 2, npm 18, ecosyste.ms 21), so the report must say **which definition** it uses:
> A dependent is a package whose **latest version** declares the target in `dependencies`, `peerDependencies` or `optionalDependencies`.
> devDependencies are tracked separately and do not propagate transitively, because they are never installed by consumers.

### Algorithm (default backend: ecosyste.ms, verified against the npm registry)

```
targets = username ? listPackagesOfMaintainer(username) : [pkg]
queue = targets (depth 0)
while queue:
  pkg, depth = queue.pop()
  for dep in paginate(dependent_packages(pkg)):          # ecosyste.ms
      packument = npmRegistry(dep.name, abbreviated)     # verify against the source of truth
      if latest version does not really depend on pkg: mark "stale-index" and skip
      record edge dep -> pkg (kind: prod|peer|optional|dev, range)
      if kind != dev and depth+1 <= maxDepth and dep not seen:
          queue.push(dep, depth+1)
```

- **Listing a user's packages**: `registry.npmjs.org/-/v1/search?text=maintainer:<user>&size=250&from=N` (paginated, max 250 per page).
  Cross-check with ecosyste.ms `/maintainers/{login}/packages`, since search can miss some packages. Take the union.
- **Verification step**: fetch each dependent's packument (`Accept: application/vnd.npm.install-v1+json`, the small format) and confirm that the edge exists in the latest version. This is what makes the list *correct* rather than "whatever the index says".
- **Transitive explosion guard**: popular packages have 100k+ transitive dependents. Flags: `--depth` (default 3), `--max-dependents-per-package` (default 1000, ordered by downloads), `--min-downloads`. The report states clearly when a result was truncated.
- **Cycles**: a `seen` set. Store the shortest path to each dependent for the "chain" column.
- **Users**: the `maintainers` of each dependent packument, aggregated as user → packages (and through what).
- **Cache**: on-disk HTTP cache (`~/.cache/npm-reach`, TTL 24h) so re-runs are quick and do not hit rate limits.
- **Concurrency**: `p-limit` at about 8 parallel requests. Retry with backoff on 429/5xx.

---

## 2. Detecting companies and how they use the packages

Signals, each with a confidence level:

1. **npm scope / org** of dependent packages, e.g. `@microsoft/*`, `@aws-sdk/*`, `@google-cloud/*`, `@vercel/*`. Matched against a curated
   `companies.json` (`{ name, npmScopes[], npmUsers[], githubOrgs[], domains[] }`, about 200 companies to start, extensible by the user).
2. **Maintainer email domains** from packuments (`@microsoft.com`, `@google.com`), matched to `domains[]`.
3. **GitHub repo owner** from the repos-usage API (e.g. `facebook/react-native` → `facebook`) and from the dependent package's `repository` field.
   Matched to `githubOrgs[]`. Optional with `GITHUB_TOKEN`: `GET /orgs/{org}` for orgs that are not in the list. If `type=Organization`
   and it has a `company`/`blog` field plus followers or public repos above a threshold, flag it as a *candidate company*.

"How they use it", for each company:
- which of their packages or repos, `direct` or `transitive` (with the chain `their-app → x → y → your-pkg`), `runtime` or `dev`, version range;
- optionally (`--code-search`, needs `GITHUB_TOKEN`): GitHub code search `"require('pkg')" OR "from 'pkg'" org:<org>`, to show actual import sites with links.

---

## 3. CLI and progress

- Node 20+ (you have v25), TypeScript or plain ESM, published as a `bin`.
- `commander` for arguments, `listr2` (or `ora` + `cli-progress`) for live progress:

```
✔ Resolved 214 packages maintained by ionicabizau
⠹ Depth 1 · 312/1,840 dependents · queue 1,528 · cache hit 61% · 4 req/s
  └ verifying anser ← react-dev-overlay
✔ Repos usage: 18,422 repos scanned · 37 company orgs
✔ Wrote report.md, report.json (1m 42s)
```

- Flags: `--depth`, `--max-dependents`, `--include-dev`, `--source ecosystems|bigquery`, `--code-search`, `--companies <file>`, `--out <dir>`, `--no-cache`, `--json-only`.
- Ctrl+C writes a partial report, marked `"partial": true`.

---

## 4. Report shape

**report.json**
```json
{
  "input": "ionicabizau", "generatedAt": "...", "definition": "...", "sources": ["ecosyste.ms", "registry.npmjs.org"],
  "truncated": false,
  "targets": [{ "name": "anser", "weeklyDownloads": 0, "directDependents": 0, "transitiveDependents": 0 }],
  "users":   [{ "username": "...", "packages": [{ "name": "...", "via": ["x", "anser"], "depth": 2, "kind": "prod" }] }],
  "companies": [{ "name": "Microsoft", "confidence": "high", "signals": ["scope:@microsoft"], "usages": [ ... ] }],
  "repos":   [{ "fullName": "org/repo", "stars": 0, "direct": true, "kind": "runtime", "package": "anser" }]
}
```

**report.md**
1. Summary: counts, sources, truncation warnings.
2. 🏢 **Companies**, as a highlighted table sorted by confidence and size, each with a collapsible `<details>` showing usages and chains.
3. Per target package: direct and transitive dependents, top by downloads.
4. Users: a table of username → number of dependent packages → top packages.
5. Notable repos, by stars.
6. Method and caveats: the definition used, index lag, truncation.

---

## 5. Milestones

1. **Spike (½ day):** the fetch layer, cache and retries. Run `gry` end to end at depth 1, then diff against the npm search `dependents` count and the npmjs.com UI by hand. **This validates correctness before anything else is built.**
2. Transitive BFS, verification, guards, progress UI.
3. Repos usage and company matching (`companies.json` seed).
4. Markdown and JSON renderers, partial-report on SIGINT.
5. Optional: `--code-search`, `--source bigquery`.
6. Tests: fixture-based (recorded HTTP) for the BFS, verification and company matching.

## Open questions
- Should devDependency dependents be shown at all? Proposal: listed under a separate section and never followed transitively.
- Is a paid or slow ground truth (BigQuery, or running your own replica) acceptable later, or should the tool stay free and API-only?
- For your account specifically (`anser` alone has about 90M downloads/month and 575 dependents), depth 3 may get very large. Should the default be depth 2?
