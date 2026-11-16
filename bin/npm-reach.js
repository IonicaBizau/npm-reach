#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../src/run.js';
import { parseInput, fmt } from '../src/util.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const HELP = `npm-reach ${pkg.version}
Find who depends, directly or transitively, on an npm user's packages, and
which companies use them. Writes a Markdown report and a JSON report.

Usage
  npm-reach <username>                  all packages maintained by <username>
  npm-reach <username>/<package>        one package (also <username>/@scope/pkg)
  npm-reach @scope/package              one scoped package

Crawl
  -d, --depth <n>             levels of dependents to follow             [2]
      --max-per-package <n>   dependents fetched per package, most
                              downloaded first                           [250]
      --max-packages <n>      stop adding dependents after this many     [3000]
      --include-dev           also list direct devDependency dependents
  -c, --concurrency <n>       packages crawled in parallel               [8]

GitHub repos and companies
      --repo-targets <n>      sample repos for the top N packages        [15]
      --repo-pages <n>        pages of 100 repos sampled per package     [3]
      --skip-repos            do not sample repositories
      --github                search package.json files in known company
                              orgs (needs GITHUB_TOKEN or GH_TOKEN; slow)
      --github-targets <n>    packages to search on GitHub               [5]
      --companies <file>      extra companies JSON, merged with the
                              built-in list
      --notable-followers <n> follower threshold for "notable orgs"      [1000]
      --notable-stars <n>     total-star threshold for "notable orgs"    [20000]

Output
  -o, --out <dir>             output directory                           [./reports]
      --name <basename>       file name without extension                [from input]
      --json-only             write only the JSON report
  -q, --quiet                 no progress output

Cache
      --cache-dir <dir>       HTTP cache location     [~/.cache/npm-reach]
      --cache-ttl <hours>     cache lifetime                             [24]
      --fresh                 ignore cached responses

  -h, --help, -v, --version

Examples
  npm-reach ionicabizau
  npm-reach ionicabizau/anser --depth 3 --github
  npm-reach sindresorhus/chalk --max-per-package 1000 -o ./out
`;

function int(name, value, def) {
  if (value == null) return def;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    console.error(`--${name} must be a non-negative integer`);
    process.exit(2);
  }
  return n;
}

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      depth: { type: 'string', short: 'd' },
      'max-per-package': { type: 'string' },
      'max-packages': { type: 'string' },
      'include-dev': { type: 'boolean' },
      concurrency: { type: 'string', short: 'c' },
      'repo-targets': { type: 'string' },
      'repo-pages': { type: 'string' },
      'skip-repos': { type: 'boolean' },
      github: { type: 'boolean' },
      'github-targets': { type: 'string' },
      companies: { type: 'string' },
      'notable-followers': { type: 'string' },
      'notable-stars': { type: 'string' },
      out: { type: 'string', short: 'o' },
      name: { type: 'string' },
      'json-only': { type: 'boolean' },
      quiet: { type: 'boolean', short: 'q' },
      'cache-dir': { type: 'string' },
      'cache-ttl': { type: 'string' },
      fresh: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
} catch (err) {
  console.error(err.message);
  console.error('Run npm-reach --help for usage.');
  process.exit(2);
}

const v = args.values;
if (v.help) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (v.version) {
  console.log(pkg.version);
  process.exit(0);
}
if (args.positionals.length !== 1) {
  process.stderr.write(HELP);
  process.exit(2);
}

let input;
try {
  input = { raw: args.positionals[0], ...parseInput(args.positionals[0]) };
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

const cacheBase = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
const opts = {
  version: pkg.version,
  depth: Math.max(1, int('depth', v.depth, 2)),
  maxPerPackage: Math.max(1, int('max-per-package', v['max-per-package'], 250)),
  maxPackages: Math.max(1, int('max-packages', v['max-packages'], 3000)),
  includeDev: !!v['include-dev'],
  concurrency: Math.max(1, int('concurrency', v.concurrency, 8)),
  repoTargets: int('repo-targets', v['repo-targets'], 15),
  repoPages: Math.max(1, int('repo-pages', v['repo-pages'], 3)),
  skipRepos: !!v['skip-repos'],
  github: !!v.github,
  githubTargets: Math.max(1, int('github-targets', v['github-targets'], 5)),
  companies: v.companies,
  notableFollowers: int('notable-followers', v['notable-followers'], 1000),
  notableStars: int('notable-stars', v['notable-stars'], 20000),
  out: path.resolve(v.out || 'reports'),
  name: v.name,
  jsonOnly: !!v['json-only'],
  quiet: !!v.quiet,
  cacheDir: path.resolve(v['cache-dir'] || path.join(cacheBase, 'npm-reach')),
  cacheTtlHours: int('cache-ttl', v['cache-ttl'], 24),
  fresh: !!v.fresh,
};

try {
  const { report, files } = await run(input, opts);
  const s = report.summary;
  const out = process.stdout;
  out.write('\n');
  out.write(`${report.partial ? '⚠️  Partial report' : '✅ Done'}: ${fmt(s.dependents)} dependent packages, ${fmt(s.users)} users, ${fmt(s.companies)} companies\n`);
  for (const c of report.companies.slice(0, 10)) {
    const where = [...new Set(c.usages.map((u) => u.name || u.fullName || u.repo))];
    out.write(`   🏢 ${c.name} (${c.confidence}): ${where.slice(0, 3).join(', ')}${where.length > 3 ? ` +${where.length - 3}` : ''}\n`);
  }
  if (report.companies.length > 10) out.write(`   …and ${report.companies.length - 10} more\n`);
  if (files.md) out.write(`   Markdown: ${files.md}\n`);
  out.write(`   JSON:     ${files.json}\n`);
  process.exit(report.partial ? 3 : 0);
} catch (err) {
  console.error(`\n✖ ${err.message}`);
  if (process.env.DEBUG) console.error(err.stack);
  process.exit(1);
}
