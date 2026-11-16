import fs from 'node:fs/promises';
import path from 'node:path';
import { Http, RateLimitError } from './http.js';
import { Progress } from './progress.js';
import * as eco from './sources/ecosystems.js';
import * as npm from './sources/npm.js';
import { crawlDependents } from './graph.js';
import { buildCompanyIndex, detectCompanies, loadCompanies } from './companies.js';
import { codeSearch } from './github.js';
import { buildReport } from './report/model.js';
import { renderMarkdown } from './report/markdown.js';
import { fmt, forEachConcurrent, isAbortError } from './util.js';

class InterruptedError extends Error {
  constructor() {
    super('Interrupted by user (Ctrl+C)');
    this.name = 'InterruptedError';
  }
}

export async function run(input, opts) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const warnings = [];
  let interrupts = 0;
  const onSigint = () => {
    interrupts++;
    if (interrupts > 1) process.exit(130);
    progress.warn('Interrupted. Writing a partial report (press Ctrl+C again to quit now)…');
    controller.abort(new InterruptedError());
  };
  const http = new Http({
    cacheDir: opts.cacheDir,
    useCache: !opts.fresh,
    ttlMs: opts.cacheTtlHours * 3600e3,
    signal: controller.signal,
    onEvent: (e) => {
      if (e.type === 'rate-wait') progress.warn(`Rate limited by ${e.host}; waiting ${Math.ceil(e.ms / 1000)}s`);
    },
  });
  const progress = new Progress({ http, quiet: opts.quiet });
  const stopped = () => controller.signal.aborted;
  process.on('SIGINT', onSigint);

  try {
    // 1. Resolve the target packages
    const targets = await resolveTargets({ input, http, progress, warnings });
    if (!targets.length) throw new Error(`No packages found for "${input.raw}"`);

    // 2. Crawl reverse dependencies
    progress.stage(`Crawling dependents (depth ${opts.depth})`);
    const graph = await crawlDependents({
      targets,
      opts,
      progress,
      shouldStop: stopped,
      source: {
        dependents: (name, o) => eco.dependentPackages(http, name, o),
        latest: (name) => npm.latestManifest(http, name),
      },
    });
    const depCount = graph.nodes.size - targets.length;
    progress.finishStage(
      ` · ${fmt(depCount)} dependent packages, ${fmt(graph.edges.length)} verified edges, ${fmt(graph.stale.length)} stale index entries dropped`,
      graph.stopReason ? 'warn' : 'ok',
    );
    let partialReason = graph.stopReason;

    // 3. Sample GitHub repositories that use the packages
    let repoScan = null;
    if (!opts.skipRepos && !stopped()) {
      repoScan = await scanRepos({ http, targets, opts: { ...opts, selfLogin: input.user }, progress, stopped });
      if (repoScan.stopReason) partialReason = partialReason ?? repoScan.stopReason;
    }

    // 4. Optional GitHub code search inside known company orgs
    const companies = loadCompanies(opts.companies);
    const companyIndex = buildCompanyIndex(companies);
    let codeRes = null;
    if (opts.github && !stopped()) {
      const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
      if (!token) {
        warnings.push('--github was given but GITHUB_TOKEN / GH_TOKEN is not set, so code search was skipped.');
        progress.warn(warnings.at(-1));
      } else {
        const top = [...targets].sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0)).slice(0, opts.githubTargets).map((t) => t.name);
        const orgs = [...new Set(companies.flatMap((c) => c.github ?? []))];
        progress.stage(`GitHub code search (${top.length} packages × ${orgs.length} company orgs)`);
        codeRes = await codeSearch({
          http,
          token,
          targets: top,
          orgs,
          signal: controller.signal,
          onProgress: (i, n, t) => progress.update(`query ${i}/${n} (~${Math.ceil(((n - i) * 6.5) / 60)} min left)`, t),
        });
        progress.finishStage(` · ${fmt(codeRes.hits.length)} hits in ${fmt(codeRes.queries)} queries`, codeRes.errors.length ? 'warn' : 'ok');
      }
    }
    if (stopped()) partialReason = partialReason ?? 'interrupted';

    // 5. Detect companies and write the reports
    progress.stage('Detecting companies and writing reports');
    const detection = detectCompanies({
      graph,
      repos: repoScan?.rows ?? [],
      codeHits: codeRes?.hits ?? [],
      companyIndex,
      notable: { followers: opts.notableFollowers, stars: opts.notableStars },
    });
    const report = buildReport({ input, opts, targets, graph, repoScan, codeSearch: codeRes, detection, startedAt, partialReason, warnings });
    const files = await writeReports(report, input, opts);
    progress.finishStage(` · ${fmt(detection.companies.length)} companies, ${fmt(report.summary.users)} users`);
    progress.stop();
    return { report, files };
  } catch (err) {
    progress.finishStage(undefined, 'fail');
    progress.stop();
    if (isAbortError(err)) throw new Error('Interrupted before any dependents were collected; no report written.');
    throw err;
  } finally {
    process.off('SIGINT', onSigint);
  }
}

async function resolveTargets({ input, http, progress, warnings }) {
  if (input.pkg) {
    progress.stage(`Resolving ${input.pkg}`);
    const [manifest, info] = await Promise.all([npm.latestManifest(http, input.pkg), eco.packageInfo(http, input.pkg)]);
    if (!manifest) throw new Error(`Package ${input.pkg} was not found on npm`);
    if (input.user) {
      const maint = npm.manifestMaintainers(manifest).map((m) => m.name.toLowerCase());
      if (maint.length && !maint.includes(input.user)) {
        warnings.push(`~${input.user} is not listed as a maintainer of ${input.pkg} (maintainers: ${maint.join(', ')}).`);
        progress.warn(warnings.at(-1));
      }
    }
    if (!info) {
      warnings.push(`${input.pkg} is not in the ecosyste.ms index yet, so its dependents cannot be listed.`);
      progress.warn(warnings.at(-1));
    }
    progress.finishStage(info ? ` · ${fmt(info.downloads)} downloads/month, ${fmt(info.dependentPackagesCount)} dependents in the index` : '');
    return [
      {
        name: input.pkg,
        description: manifest.description,
        downloads: info?.downloads,
        dependentPackagesCount: info?.dependentPackagesCount,
        dependentReposCount: info?.dependentReposCount,
        maintainers: npm.manifestMaintainers(manifest),
      },
    ];
  }

  progress.stage(`Listing packages maintained by ~${input.user}`);
  let ecoCount = 0;
  let npmCount = 0;
  const show = () => progress.update(`${fmt(ecoCount)} from ecosyste.ms · ${fmt(npmCount)} from npm search`);
  const [fromEco, fromNpm] = await Promise.all([
    eco.maintainerPackages(http, input.user, { onPage: (n) => ((ecoCount = n), show()) }).catch((err) => {
      if (isAbortError(err) || err instanceof RateLimitError) throw err;
      warnings.push(`ecosyste.ms maintainer lookup failed: ${err.message}`);
      return [];
    }),
    npm.searchMaintainerPackages(http, input.user, { onPage: (n) => ((npmCount = n), show()) }).catch((err) => {
      if (isAbortError(err)) throw err;
      warnings.push(`npm search failed: ${err.message}`);
      return [];
    }),
  ]);
  const byName = new Map();
  for (const p of fromEco) byName.set(p.name, { ...p });
  for (const p of fromNpm) {
    const e = byName.get(p.name);
    if (e) Object.assign(e, { npmDependentsCount: p.npmDependentsCount, downloads: e.downloads ?? p.downloads, description: e.description ?? p.description });
    else byName.set(p.name, { name: p.name, description: p.description, downloads: p.downloads, npmDependentsCount: p.npmDependentsCount });
  }
  const targets = [...byName.values()];
  const onlyNpm = fromNpm.filter((p) => !fromEco.some((e) => e.name === p.name)).length;
  const withDeps = targets.filter((t) => t.dependentPackagesCount !== 0).length;
  progress.finishStage(
    ` · ${fmt(targets.length)} packages (${fmt(onlyNpm)} found only via npm search), ${fmt(withDeps)} with dependents in the index`,
  );
  return targets;
}

async function scanRepos({ http, targets, opts, progress, stopped }) {
  const candidates = [...targets]
    .filter((t) => t.dependentReposCount !== 0)
    .sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0))
    .slice(0, opts.repoTargets);
  progress.stage(`Sampling GitHub repos for the top ${candidates.length} packages`);
  const out = { targets: [], rows: [], errors: [], stopReason: null };
  let done = 0;
  await forEachConcurrent(
    candidates,
    3,
    async (t) => {
      progress.update(`${done}/${candidates.length} packages · ${fmt(out.rows.length)} repo rows`, t.name);
      try {
        const usage = await eco.repoUsage(http, t.name);
        const entry = { name: t.name, dependentsCount: usage?.dependentsCount ?? 0, sampled: 0, exhausted: true };
        if (entry.dependentsCount > 0) {
          const res = await eco.repoDependencies(http, t.name, {
            pages: opts.repoPages,
            onPage: (n) => progress.update(`${done}/${candidates.length} packages · ${fmt(out.rows.length + n)} repo rows`, `${t.name} (${fmt(n)} rows)`),
          });
          if (res.error) entry.note = `sampling stopped early: ${res.error}`;
          entry.sampled = res.rows.length;
          entry.exhausted = res.exhausted;
          out.rows.push(...res.rows);
        }
        out.targets.push(entry);
      } catch (err) {
        if (err instanceof RateLimitError) out.stopReason = err.message;
        else if (!isAbortError(err)) out.errors.push({ target: t.name, step: 'repo usage', error: err.message });
      }
      done++;
    },
    () => stopped() || !!out.stopReason,
  );
  // De-duplicate rows (the same repo can appear through several manifests) and drop the user's own repos
  const seen = new Set();
  const self = opts.selfLogin?.toLowerCase();
  out.rows = out.rows.filter((r) => {
    const k = `${r.fullName}>${r.target}`;
    if (seen.has(k) || (self && r.owner?.toLowerCase() === self)) return false;
    seen.add(k);
    return true;
  });
  const owners = new Set(out.rows.map((r) => r.owner)).size;
  progress.finishStage(` · ${fmt(out.rows.length)} repos from ${fmt(owners)} owners`, out.errors.length ? 'warn' : 'ok');
  return out;
}

async function writeReports(report, input, opts) {
  await fs.mkdir(opts.out, { recursive: true });
  const slug = (opts.name || input.raw).replace(/^@/, '').replace(/[@/\\:]+/g, '__').replace(/[^\w.-]/g, '_');
  const md = path.join(opts.out, `${slug}.md`);
  const json = path.join(opts.out, `${slug}.json`);
  const files = { json };
  await fs.writeFile(json, JSON.stringify(report, null, 2));
  if (!opts.jsonOnly) {
    await fs.writeFile(md, renderMarkdown(report));
    files.md = md;
  }
  return files;
}
