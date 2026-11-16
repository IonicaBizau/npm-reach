/**
 * Build the report object. The JSON file is this object, and the Markdown file is rendered from it.
 */
export function buildReport({ input, opts, targets, graph, repoScan, codeSearch, detection, startedAt, partialReason, warnings = [] }) {
  const ownUser = input.user?.toLowerCase();
  const nodes = [...graph.nodes.values()];
  const dependents = nodes.filter((n) => !n.isTarget);

  // Per-target statistics
  const directCount = new Map();
  const directDev = new Map();
  for (const e of graph.edges) {
    const to = graph.nodes.get(e.to);
    if (!to?.isTarget || graph.nodes.get(e.from)?.isTarget) continue; // ignore edges between the user's own packages
    const m = e.kind === 'dev' ? directDev : directCount;
    m.set(e.to, (m.get(e.to) ?? 0) + 1);
  }
  const edgeSet = new Set(graph.edges.map((e) => `${e.from}>${e.to}`));
  const transitiveCount = new Map();
  const topDependents = new Map();
  for (const n of dependents) {
    for (const t of n.reaches ?? []) {
      if (!topDependents.has(t)) topDependents.set(t, []);
      topDependents.get(t).push(n);
      if (!edgeSet.has(`${n.name}>${t}`)) transitiveCount.set(t, (transitiveCount.get(t) ?? 0) + 1);
    }
  }
  const repoByTarget = new Map((repoScan?.targets ?? []).map((r) => [r.name, r]));

  const targetRows = targets
    .map((t) => ({
      name: t.name,
      url: `https://www.npmjs.com/package/${t.name}`,
      description: t.description,
      downloads: t.downloads,
      indexDependentsAnyVersion: t.dependentPackagesCount,
      npmDependentsCount: t.npmDependentsCount,
      directDependents: directCount.get(t.name) ?? 0,
      directDevDependents: directDev.get(t.name) ?? 0,
      transitiveDependents: transitiveCount.get(t.name) ?? 0,
      dependentRepos: repoByTarget.get(t.name)?.dependentsCount ?? t.dependentReposCount,
      topDependents: (topDependents.get(t.name) ?? [])
        .sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0))
        .slice(0, 5)
        .map((n) => n.name),
    }))
    .sort((a, b) => b.directDependents + b.transitiveDependents - (a.directDependents + a.transitiveDependents) || (b.downloads ?? 0) - (a.downloads ?? 0));

  // Users: the maintainers of dependent packages
  const users = new Map();
  for (const n of dependents) {
    for (const m of n.maintainers ?? []) {
      const key = m.name.toLowerCase();
      if (key === ownUser) continue;
      if (!users.has(key)) users.set(key, { username: m.name, url: `https://www.npmjs.com/~${m.name}`, downloads: 0, packages: [] });
      const u = users.get(key);
      u.packages.push({ name: n.name, downloads: n.downloads, depth: n.depth, direct: n.direct, edgeKind: n.edgeKind, reaches: n.reaches });
      u.downloads += n.downloads ?? 0;
    }
  }
  const userRows = [...users.values()]
    .map((u) => ({ ...u, packages: u.packages.sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0)) }))
    .sort((a, b) => b.downloads - a.downloads || b.packages.length - a.packages.length);

  const truncation = [];
  if (graph.capped) truncation.push(`Stopped adding packages at --max-packages=${opts.maxPackages}.`);
  if (graph.truncated.length) {
    truncation.push(
      `${graph.truncated.length} package(s) had more than --max-per-package=${opts.maxPerPackage} dependents. Only the most-downloaded ones were followed: ` +
        graph.truncated.slice(0, 10).map((t) => t.name).join(', ') +
        (graph.truncated.length > 10 ? ', …' : ''),
    );
  }

  return {
    tool: 'npm-reach',
    version: opts.version,
    input: input.raw,
    user: input.user ?? null,
    package: input.pkg ?? null,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    partial: !!partialReason,
    partialReason: partialReason ?? null,
    options: {
      depth: opts.depth,
      maxPerPackage: opts.maxPerPackage,
      maxPackages: opts.maxPackages,
      includeDev: opts.includeDev,
      repoTargets: opts.repoTargets,
      repoPages: opts.repoPages,
      github: opts.github,
    },
    definition:
      'A dependent is an npm package whose LATEST published version declares the target in dependencies, ' +
      'optionalDependencies or peerDependencies (devDependencies are listed only with --include-dev and never followed transitively). ' +
      'Candidates come from the ecosyste.ms index and every edge is re-verified against registry.npmjs.org.',
    sources: [
      'registry.npmjs.org (package lists and verification)',
      'packages.ecosyste.ms (reverse-dependency index)',
      'repos.ecosyste.ms (GitHub repositories using the packages)',
      ...(opts.github ? ['api.github.com (code search)'] : []),
    ],
    truncation,
    warnings,
    summary: {
      targets: targets.length,
      targetsWithDependents: targetRows.filter((t) => t.directDependents + t.transitiveDependents > 0).length,
      dependents: dependents.length,
      directDependents: dependents.filter((n) => n.direct).length,
      transitiveDependents: dependents.filter((n) => !n.direct).length,
      users: userRows.length,
      companies: detection.companies.length,
      notableOrgs: detection.notableOrgs.length,
      staleIndexEntries: graph.stale.length,
      reposSampled: repoScan?.rows.length ?? 0,
      reposKnown: (repoScan?.targets ?? []).reduce((a, t) => a + (t.dependentsCount ?? 0), 0),
      codeSearchHits: codeSearch?.hits.length ?? 0,
    },
    companies: detection.companies,
    notableOrgs: detection.notableOrgs,
    targets: targetRows,
    users: userRows,
    dependents: dependents
      .sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0))
      .map((n) => ({
        name: n.name,
        version: n.version,
        description: n.description,
        downloads: n.downloads,
        depth: n.depth,
        direct: n.direct,
        edgeKind: n.edgeKind,
        chain: n.chain,
        reaches: n.reaches,
        repository: n.repository,
        owner: n.owner?.login,
        maintainers: (n.maintainers ?? []).map((m) => m.name),
        deprecated: n.deprecated,
      })),
    edges: graph.edges,
    repos: {
      scanned: repoScan?.targets ?? [],
      rows: (repoScan?.rows ?? []).sort((a, b) => b.stars - a.stars),
    },
    codeSearch: codeSearch ?? null,
    stale: graph.stale,
    errors: [...graph.errors, ...(repoScan?.errors ?? []), ...(codeSearch?.errors ?? [])],
  };
}
