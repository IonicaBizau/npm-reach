import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseInput, githubRepoFromUrl } from '../src/util.js';
import { findEdge } from '../src/sources/npm.js';
import { crawlDependents } from '../src/graph.js';
import { buildCompanyIndex, detectCompanies, matchDomain } from '../src/companies.js';
import { buildReport } from '../src/report/model.js';
import { renderMarkdown } from '../src/report/markdown.js';

test('parseInput', () => {
  assert.deepEqual(parseInput('IonicaBizau'), { user: 'ionicabizau' });
  assert.deepEqual(parseInput('ionicabizau/gry'), { user: 'ionicabizau', pkg: 'gry' });
  assert.deepEqual(parseInput('ionicabizau/@scope/pkg'), { user: 'ionicabizau', pkg: '@scope/pkg' });
  assert.deepEqual(parseInput('@scope/pkg'), { pkg: '@scope/pkg' });
  assert.deepEqual(parseInput('~sindresorhus'), { user: 'sindresorhus' });
  assert.throws(() => parseInput('a/b/c'));
  assert.throws(() => parseInput(''));
});

test('githubRepoFromUrl handles npm repository formats', () => {
  assert.equal(githubRepoFromUrl('git+https://github.com/vercel/next.js.git').fullName, 'vercel/next.js');
  assert.equal(githubRepoFromUrl('git@github.com:foo/bar.git').fullName, 'foo/bar');
  assert.equal(githubRepoFromUrl('github:foo/bar').fullName, 'foo/bar');
  assert.equal(githubRepoFromUrl('https://github.com/foo/bar/tree/main/packages/x').fullName, 'foo/bar');
  assert.equal(githubRepoFromUrl('https://gitlab.com/foo/bar'), null);
});

test('findEdge detects every dependency kind and aliases', () => {
  const m = {
    dependencies: { a: '^1.0.0', 'my-b': 'npm:b@^2' },
    peerDependencies: { c: '*' },
    optionalDependencies: { d: '1' },
    devDependencies: { e: '1' },
  };
  assert.deepEqual(findEdge(m, 'a'), { kind: 'prod', range: '^1.0.0' });
  assert.equal(findEdge(m, 'b').kind, 'prod');
  assert.equal(findEdge(m, 'b').alias, 'my-b');
  assert.equal(findEdge(m, 'c').kind, 'peer');
  assert.equal(findEdge(m, 'd').kind, 'optional');
  assert.equal(findEdge(m, 'e').kind, 'dev');
  assert.equal(findEdge(m, 'zzz'), null);
  assert.equal(findEdge(null, 'a'), null);
});

// A fake world:  target <- A <- B <- C,  target <- D (dev only),  stale X, D also depends on A
function fakeSource() {
  const index = {
    target: [
      { name: 'A', downloads: 100 },
      { name: 'X', downloads: 5 },
      { name: '@microsoft/thing', downloads: 50, owner: { login: 'microsoft', kind: 'organization' } },
    ],
    A: [{ name: 'B', downloads: 10, owner: { login: 'bigorg', kind: 'organization', followers: 5000, name: 'Big Org' } }],
    B: [{ name: 'C', downloads: 1 }],
    C: [],
  };
  const devIndex = { target: [{ name: 'D', downloads: 7 }] };
  const manifests = {
    A: { version: '1.0.0', dependencies: { target: '^1' }, maintainers: [{ name: 'alice', email: 'alice@example.com' }] },
    B: { version: '1.0.0', dependencies: { A: '^1' }, maintainers: [{ name: 'bob', email: 'bob@google.com' }] },
    C: { version: '1.0.0', peerDependencies: { B: '^1' }, maintainers: [{ name: 'carol' }] },
    D: { version: '1.0.0', devDependencies: { target: '^1' }, maintainers: [{ name: 'dave' }] },
    X: { version: '2.0.0', dependencies: {} },
    '@microsoft/thing': { version: '1.0.0', dependencies: { target: '1' }, maintainers: [{ name: 'msft-bot' }] },
  };
  return {
    dependents: async (name, { kind }) => ({ items: (kind === 'Development' ? devIndex : index)[name] ?? [], truncated: false }),
    latest: async (name) => manifests[name] ?? null,
  };
}

test('crawl follows runtime edges, verifies against npm and drops stale entries', async () => {
  const graph = await crawlDependents({
    targets: [{ name: 'target', downloads: 1000 }],
    source: fakeSource(),
    opts: { depth: 3, includeDev: true },
  });
  const names = [...graph.nodes.keys()].sort();
  assert.deepEqual(names, ['@microsoft/thing', 'A', 'B', 'C', 'D', 'target']);
  assert.deepEqual(graph.stale.map((s) => s.dependent), ['X']);
  const C = graph.nodes.get('C');
  assert.deepEqual(C.chain, ['C', 'B', 'A', 'target']);
  assert.equal(C.depth, 3);
  assert.equal(C.direct, false);
  assert.deepEqual(C.reaches, ['target']);
  assert.equal(graph.nodes.get('A').direct, true);
  assert.equal(graph.nodes.get('D').edgeKind, 'dev');
  assert.equal(graph.nodes.get('D').followed, false);
});

test('crawl respects depth', async () => {
  const graph = await crawlDependents({ targets: [{ name: 'target' }], source: fakeSource(), opts: { depth: 1 } });
  assert.ok(!graph.nodes.has('B'));
  assert.ok(graph.nodes.has('A'));
});

test('crawl respects maxPackages and reports capping', async () => {
  const graph = await crawlDependents({ targets: [{ name: 'target' }], source: fakeSource(), opts: { depth: 3, maxPackages: 1, concurrency: 1 } });
  assert.equal(graph.nodes.size, 2);
  assert.equal(graph.capped, true);
});

test('company detection by scope, GitHub org, email domain and notable orgs', async () => {
  const graph = await crawlDependents({ targets: [{ name: 'target' }], source: fakeSource(), opts: { depth: 3 } });
  const idx = buildCompanyIndex([
    { name: 'Microsoft', github: ['microsoft'], npmScopes: ['@microsoft'], domains: ['microsoft.com'] },
    { name: 'Google', github: ['google'], npmScopes: [], domains: ['google.com'] },
  ]);
  const repos = [{ target: 'target', fullName: 'google/foo', owner: 'google', stars: 10, direct: false, kind: 'runtime', manifest: 'package-lock.json' }];
  const { companies, notableOrgs } = detectCompanies({ graph, repos, companyIndex: idx });
  const ms = companies.find((c) => c.name === 'Microsoft');
  assert.equal(ms.confidence, 'high');
  assert.equal(ms.usages[0].name, '@microsoft/thing');
  const g = companies.find((c) => c.name === 'Google');
  assert.equal(g.confidence, 'high'); // the repo signal raises the medium email signal
  assert.deepEqual(g.usages.map((u) => u.type).sort(), ['package', 'repo']);
  assert.deepEqual(notableOrgs.map((o) => o.login), ['bigorg']);
});

test('matchDomain matches subdomains and ignores unknown domains', () => {
  const idx = buildCompanyIndex([{ name: 'Microsoft', domains: ['microsoft.com'] }]);
  assert.equal(matchDomain(idx, 'x@corp.microsoft.com').company.name, 'Microsoft');
  assert.equal(matchDomain(idx, 'x@gmail.com'), null);
  assert.equal(matchDomain(idx, 'nonsense'), null);
});

test('report model and markdown render', async () => {
  const targets = [{ name: 'target', downloads: 1000 }];
  const graph = await crawlDependents({ targets, source: fakeSource(), opts: { depth: 3 } });
  const idx = buildCompanyIndex([{ name: 'Microsoft', github: ['microsoft'], npmScopes: ['@microsoft'] }]);
  const detection = detectCompanies({ graph, companyIndex: idx });
  const report = buildReport({
    input: { raw: 'someone/target', user: 'someone', pkg: 'target' },
    opts: { depth: 3, maxPerPackage: 250, maxPackages: 3000, version: 'test' },
    targets,
    graph,
    detection,
    startedAt: Date.now(),
  });
  assert.equal(report.summary.dependents, 4);
  assert.equal(report.summary.directDependents, 2);
  assert.equal(report.targets[0].directDependents, 2);
  assert.equal(report.targets[0].transitiveDependents, 2);
  assert.deepEqual(report.users.map((u) => u.username).sort(), ['alice', 'bob', 'carol', 'msft-bot']);
  const md = renderMarkdown(report);
  assert.match(md, /## 🏢 Companies using these packages/);
  assert.match(md, /\*\*Microsoft\*\*/);
  assert.match(md, /`C` → `B` → `A` → `target`/);
  assert.match(md, /failed verification/);
});

test('isTestPath flags fixtures and examples only', async () => {
  const { isTestPath } = await import('../src/companies.js');
  assert.equal(isTestPath('lockfile-tests/fixtures/x/bun.lock'), true);
  assert.equal(isTestPath('examples/basic/package.json'), true);
  assert.equal(isTestPath('package-lock.json'), false);
  assert.equal(isTestPath('src/ui/package-lock.json'), false);
});

test('a repository-field match alone is medium confidence', () => {
  const idx = buildCompanyIndex([{ name: 'Gatsby', github: ['gatsbyjs'], npmScopes: ['@gatsbyjs'] }]);
  const fork = { name: '@someone/gatsby', owner: { login: 'gatsbyjs' }, maintainers: [{ name: 'someone' }] };
  assert.equal(detectCompanies({ graph: { nodes: new Map([['x', fork]]) }, companyIndex: idx }).companies[0].confidence, 'medium');
});
