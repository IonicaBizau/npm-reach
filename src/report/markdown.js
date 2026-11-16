import { fmt, fmtDuration } from '../util.js';

const esc = (s) =>
  String(s ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .replace(/</g, '&lt;')
    .trim();
const code = (s) => '`' + String(s).replace(/`/g, "'") + '`';
const pkgLink = (name) => `[${code(name)}](https://www.npmjs.com/package/${name})`;
const trunc = (s, n = 90) => {
  const t = esc(s);
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
const badge = { high: '🟢 high', medium: '🟡 medium', low: '⚪ low' };
const kindLabel = { prod: 'dependency', peer: 'peer dependency', optional: 'optional dependency', dev: 'devDependency' };

function table(headers, rows) {
  if (!rows.length) return '_None._\n';
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n') + '\n';
}

function chainText(chain) {
  return (chain ?? []).map(code).join(' → ');
}

function usageHow(u) {
  if (u.type === 'package') {
    const how = u.direct ? `direct ${kindLabel[u.edgeKind] ?? 'dependency'}` : `transitive (depth ${u.depth})`;
    return `${how}<br>${chainText(u.chain)}`;
  }
  if (u.type === 'repo') {
    return (
      `${u.direct ? 'direct' : 'transitive'} ${u.kind ?? ''} in ${code(u.manifest ?? 'manifest')}` +
      `${u.requirements ? ` (${code(u.requirements)})` : ''} → ${code(u.target)}` +
      (u.testOnly ? ' _(test fixture or example)_' : '')
    );
  }
  if (u.type === 'code') return `referenced in [${code(u.path)}](${u.url}) → ${code(u.target)}`;
  return '';
}

function usageWhere(u) {
  if (u.type === 'package') {
    const weak = u.confidence !== 'high' ? `<br>_${esc(u.signal)} only (could be a fork)_` : '';
    return `📦 ${pkgLink(u.name)}${u.deprecated ? ' _(deprecated)_' : ''}${u.signal?.startsWith('GitHub repo') ? weak : ''}`;
  }
  if (u.type === 'repo') return `🗂️ [${esc(u.fullName)}](${u.url})`;
  if (u.type === 'code') return `🔎 [${esc(u.repo)}](https://github.com/${u.repo})`;
  return '';
}

function usageScale(u) {
  if (u.type === 'package') return u.downloads != null ? `${fmt(u.downloads)} dl/mo` : '–';
  return u.stars != null ? `★ ${fmt(u.stars)}` : '–';
}

export function renderMarkdown(r) {
  const out = [];
  const title = r.package ? `${code(r.package)}${r.user ? ` (by ~${r.user})` : ''}` : `packages by ~${r.user}`;
  out.push(`# Who depends on ${title}`);
  out.push('');
  out.push(
    `> Generated ${r.generatedAt.slice(0, 16).replace('T', ' ')} UTC by **npm-reach** in ${fmtDuration(r.durationMs)} · ` +
      `depth ${r.options.depth} · max ${fmt(r.options.maxPerPackage)} dependents per package`,
  );
  if (r.partial) out.push(`>\n> ⚠️ **Partial report:** ${esc(r.partialReason)}`);
  for (const t of r.truncation) out.push(`>\n> ✂️ ${esc(t)}`);
  for (const w of r.warnings) out.push(`>\n> ⚠️ ${esc(w)}`);
  out.push('');

  const s = r.summary;
  out.push('## Summary\n');
  out.push(
    table(
      ['', ''],
      [
        ['Your packages analysed', `${fmt(s.targets)} (${fmt(s.targetsWithDependents)} with dependents)`],
        ['Dependent packages (verified)', `**${fmt(s.dependents)}**, of which ${fmt(s.directDependents)} are direct and ${fmt(s.transitiveDependents)} transitive`],
        ['npm users maintaining them', `**${fmt(s.users)}**`],
        ['Known companies', `**${fmt(s.companies)}**`],
        ['Other notable GitHub orgs', fmt(s.notableOrgs)],
        ['GitHub repos using them (index)', `${fmt(s.reposKnown)} known, ${fmt(s.reposSampled)} sampled`],
        ['Stale index entries dropped', fmt(s.staleIndexEntries)],
      ],
    ),
  );

  // Companies
  out.push('## 🏢 Companies using these packages\n');
  if (!r.companies.length) {
    out.push('_No known companies detected. Try a larger `--depth`, `--max-per-package` or `--repo-pages`, or pass `--github`._\n');
  } else {
    out.push(
      table(
        ['Company', 'Confidence', 'Via', 'Reaches your packages', 'Top usage'],
        r.companies.map((c) => {
          const pk = c.usages.filter((u) => u.type === 'package').length;
          const rp = c.usages.filter((u) => u.type === 'repo').length;
          const cs = c.usages.filter((u) => u.type === 'code').length;
          const via = [pk && `${pk} package${pk > 1 ? 's' : ''}`, rp && `${rp} repo${rp > 1 ? 's' : ''}`, cs && `${cs} code hit${cs > 1 ? 's' : ''}`]
            .filter(Boolean)
            .join(', ');
          const top = c.usages[0];
          return [
            `**${esc(c.name)}**`,
            badge[c.confidence],
            via,
            c.reaches.slice(0, 4).map(code).join(', ') + (c.reaches.length > 4 ? ` +${c.reaches.length - 4}` : ''),
            top ? usageWhere(top) : '',
          ];
        }),
      ),
    );

    for (const c of r.companies) {
      out.push(`### ${esc(c.name)}\n`);
      out.push(`**Confidence:** ${badge[c.confidence]}<br>**Signals:** ${c.signals.slice(0, 6).map(esc).join('; ')}${c.signals.length > 6 ? '; …' : ''}\n`);
      const rows = c.usages.slice(0, 25).map((u) => [usageWhere(u), usageHow(u), usageScale(u)]);
      out.push(table(['Where', 'How they use it', 'Scale'], rows));
      if (c.usages.length > 25) out.push(`_…and ${c.usages.length - 25} more (see the JSON report)._\n`);
    }
  }

  if (r.notableOrgs.length) {
    out.push('## 🏛️ Other notable organizations\n');
    out.push('GitHub organizations that are not in the company list but are popular (by followers or total stars) and own a dependent package.\n');
    out.push(
      table(
        ['Organization', 'Followers', 'Total ★', 'Website', 'Uses (via)'],
        r.notableOrgs.slice(0, 50).map((o) => [
          `[**${esc(o.name || o.login)}**](${o.url})`,
          fmt(o.followers),
          fmt(o.totalStars),
          o.website ? `<${esc(o.website)}>` : '–',
          o.usages
            .slice(0, 3)
            .map((u) => `${pkgLink(u.name)} → ${(u.reaches ?? []).map(code).join(', ')}`)
            .join('<br>'),
        ]),
      ),
    );
  }

  // Targets
  out.push('## 📦 Your packages\n');
  const shownTargets = r.targets.filter((t) => t.directDependents + t.transitiveDependents + t.directDevDependents > 0);
  out.push(
    table(
      ['Package', 'Downloads/mo', 'Direct', 'Transitive', 'Repos (index)', 'Top dependents'],
      shownTargets.slice(0, 100).map((t) => [
        pkgLink(t.name),
        fmt(t.downloads),
        fmt(t.directDependents) + (t.directDevDependents ? ` (+${fmt(t.directDevDependents)} dev)` : ''),
        fmt(t.transitiveDependents),
        fmt(t.dependentRepos),
        t.topDependents.map(code).join(', '),
      ]),
    ),
  );
  const noDeps = r.targets.length - shownTargets.length;
  if (shownTargets.length > 100) out.push(`_…${shownTargets.length - 100} more in the JSON report._\n`);
  if (noDeps > 0) out.push(`_${fmt(noDeps)} package(s) have no verified dependents._\n`);

  // Users
  out.push('## 👥 Users whose packages depend on yours\n');
  out.push(
    table(
      ['User', 'Dependent packages', 'Combined downloads/mo', 'Top packages → your package'],
      r.users.slice(0, 150).map((u) => [
        `[~${esc(u.username)}](${u.url})`,
        fmt(u.packages.length),
        fmt(u.downloads),
        u.packages
          .slice(0, 3)
          .map((p) => `${code(p.name)} → ${(p.reaches ?? []).slice(0, 2).map(code).join(', ')}${p.direct ? '' : ' _(transitive)_'}`)
          .join('<br>'),
      ]),
    ),
  );
  if (r.users.length > 150) out.push(`_…${fmt(r.users.length - 150)} more users in the JSON report._\n`);

  // Top dependents
  out.push('## 🔗 Most-downloaded dependents\n');
  out.push(
    table(
      ['Package', 'Downloads/mo', 'How', 'Maintainers'],
      r.dependents.slice(0, 50).map((d) => [
        pkgLink(d.name) + (d.deprecated ? ' _(deprecated)_' : ''),
        fmt(d.downloads),
        (d.direct ? `direct ${kindLabel[d.edgeKind] ?? ''}` : `transitive (depth ${d.depth})`) + `<br>${chainText(d.chain)}`,
        d.maintainers.slice(0, 4).map((m) => `~${esc(m)}`).join(', '),
      ]),
    ),
  );

  // Repos
  if (r.repos.rows.length) {
    out.push('## 🗂️ GitHub repositories (sample, by stars)\n');
    out.push(
      'repos.ecosyste.ms returns repositories unsorted, so this is a sample of the first pages per package. ' +
        'Each row comes from a parsed manifest or lockfile.\n',
    );
    out.push(
      table(
        ['Repository', '★', 'Uses', 'How'],
        r.repos.rows
          .filter((x) => !x.fork)
          .slice(0, 40)
          .map((x) => [`[${esc(x.fullName)}](${x.url})`, fmt(x.stars), code(x.target), `${x.direct ? 'direct' : 'transitive'} ${x.kind ?? ''} (${code(x.manifest ?? '?')})`]),
      ),
    );
    out.push(
      table(
        ['Package', 'Repos known', 'Sampled', 'Complete'],
        r.repos.scanned.map((t) => [code(t.name), fmt(t.dependentsCount), fmt(t.sampled), t.exhausted ? 'yes' : 'no']),
      ),
    );
  }

  if (r.codeSearch?.hits.length) {
    out.push('## 🔎 GitHub code search hits\n');
    out.push(
      table(
        ['Repository', 'File', 'Package'],
        r.codeSearch.hits.slice(0, 100).map((h) => [`[${esc(h.repo)}](https://github.com/${h.repo})`, `[${code(h.path)}](${h.url})`, code(h.target)]),
      ),
    );
  }

  if (r.stale.length) {
    out.push('## ⚠️ Index entries that failed verification\n');
    out.push(`ecosyste.ms listed these as dependents, but their latest version on npm does not depend on the package, so they were excluded.\n`);
    out.push('<details><summary>' + fmt(r.stale.length) + ' entries</summary>\n');
    out.push(table(['Dependent', 'Dependency', 'Reason'], r.stale.slice(0, 300).map((x) => [code(x.dependent), code(x.dependency), esc(x.reason)])));
    out.push('</details>\n');
  }

  if (r.errors.length) {
    out.push('## ❗ Errors\n');
    out.push(table(['Item', 'Step', 'Error'], r.errors.slice(0, 50).map((e) => [code(e.package ?? e.target ?? '?'), esc(e.step), trunc(e.error, 140)])));
  }

  out.push('## Method and caveats\n');
  out.push(`- **Definition:** ${esc(r.definition)}`);
  out.push(`- **Sources:** ${r.sources.map(esc).join('; ')}.`);
  out.push(
    '- **Known blind spots:** ecosyste.ms does not index `peerDependencies`, so packages that list yours only as a peer are missed. ' +
      'The index can lag npm by days to weeks. Private packages and private repositories are invisible.',
  );
  out.push(
    '- **Company detection** matches npm scopes, GitHub orgs, npm usernames and maintainer email domains against a curated list (`src/data/companies.json`; extend it with `--companies`). ' +
      'A package under a company scope proves the company *publishes* something that depends on your package, not necessarily that it runs it in production.',
  );
  out.push(
    `- **Users** are the maintainers listed on each dependent's latest version${r.user ? ` (~${esc(r.user)} is excluded)` : ''}.`,
  );
  out.push('');
  return out.join('\n');
}
