# npm-reach

Find out **who depends on an npm user's packages**, directly or transitively, and **which companies use them**.
Generates a Markdown and a JSON report, with live progress in the terminal.

```sh
npm-reach ionicabizau            # every package maintained by ~ionicabizau
npm-reach ionicabizau/anser      # one package
npm-reach @scope/package         # one scoped package
```

No dependencies. Needs Node 20 or later.

```sh
node bin/npm-reach.js --help
npm link            # optional: puts `npm-reach` on your PATH
npm test
```

## What it does

1. **Resolves your packages.** It takes the union of the npm search API (`maintainer:<user>`) and the ecosyste.ms maintainer index.
2. **Crawls reverse dependencies breadth-first** using the ecosyste.ms index, most-downloaded first. It goes to `--depth` levels.
3. **Verifies every edge** against the dependent's `latest` manifest on registry.npmjs.org. Removed packages and dependents that dropped your package are listed as *stale* and excluded.
4. **Samples GitHub repositories** that use your top packages (repos.ecosyste.ms parses their `package.json` files and lockfiles, so it shows direct vs transitive and runtime vs dev).
5. **Detects companies** by matching npm scopes, GitHub orgs, npm usernames and maintainer email domains against `src/data/companies.json`. GitHub orgs that are popular but not on the list are reported as *notable organizations*.
6. Optional `--github`: **GitHub code search** for your package name in the `package.json` files of known company orgs. Needs `GITHUB_TOKEN` or `GH_TOKEN`. It is slow, because GitHub allows about 10 code searches per minute.

## Why listing dependents is hard, and what this tool trusts

| Source | Status |
|---|---|
| `registry.npmjs.org/-/_view/dependedUpon` | removed (404) |
| `npmjs.com/browse/depended/<pkg>` | blocked for scripts (403) |
| npm search `dependents` field | a count only |
| deps.dev API | counts only, and per version |
| **packages.ecosyste.ms** `dependent_packages` | **a list**: packages whose *latest* version depends on yours (used here) |
| **repos.ecosyste.ms** usage | GitHub repos, from manifests and lockfiles (used here) |

ecosyste.ms builds its own copy of the registry. It finds names from `all-the-package-names`, the npm RSS feed and its own changes watcher, then fetches each packument and indexes `dependencies`, `devDependencies` and `optionalDependencies`.
Consequences:

- **`peerDependencies` are not indexed.** Packages that list yours *only* as a peer dependency are missed.
- The index can lag npm, and it still lists removed packages. That is why npm-reach re-checks every edge against npm.
- Its `dependent_packages_count` covers *any* version, while the list covers the *latest* version, so the two numbers differ.
- The anonymous rate limit is **5,000 requests per hour**. Responses are cached on disk for 24 hours (`~/.cache/npm-reach`), so re-runs are cheap.

## Options (most useful)

| Flag | Default | |
|---|---|---|
| `-d, --depth` | 2 | levels of dependents to follow |
| `--max-per-package` | 250 | dependents per package, most-downloaded first |
| `--max-packages` | 3000 | global cap |
| `--include-dev` | off | also list direct devDependency dependents (never followed further) |
| `--repo-targets` / `--repo-pages` | 15 / 3 | how many repos to sample |
| `--github` | off | GitHub code search in company orgs |
| `--companies <file>` | | extra companies, same shape as `src/data/companies.json` |
| `-o, --out` | `./reports` | output directory |
| `--fresh` | | ignore the cache |

Ctrl+C writes a **partial report** and exits with code 3. Exit code 0 means the report is complete.

## Output

- `reports/<input>.md`: summary, companies (with how each one uses your packages, including the full dependency chain), notable orgs, your packages, users, top dependents, repos, stale index entries and method notes.
- `reports/<input>.json`: the same data plus the full edge list, for further processing.
