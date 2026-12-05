import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TOKEN = process.env.ORG_TOKEN || process.env.PROFILE_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
if (!TOKEN) {
  console.error('GITHUB_TOKEN is required');
  process.exit(1);
}

const ORG = process.env.ORG_LOGIN || 'RELYBAL-HUB';
const TAGLINE = process.env.ORG_TAGLINE || 'One Name. Every Project. Infinite Possibilities.';
const ACCENT = process.env.ORG_ACCENT || '#5ad1d8';
const ROOT = process.cwd();
const ASSETS = join(ROOT, 'profile', 'assets');
mkdirSync(ASSETS, { recursive: true });

const headers = {
  Authorization: `Bearer ${TOKEN}`,
  'Content-Type': 'application/json',
  'User-Agent': `${ORG.toLowerCase()}-profile-telemetry`,
  Accept: 'application/vnd.github+json',
};

const esc = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

async function graphql(query, variables = {}) {
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers,
    body: JSON.stringify({ query, variables }),
  });
  const json = await response.json();
  if (!response.ok || json.errors) {
    throw new Error(`GraphQL failed: ${JSON.stringify(json.errors ?? json)}`);
  }
  return json.data;
}

async function rest(path) {
  const response = await fetch(`https://api.github.com${path}`, { headers });
  if (!response.ok) return null;
  return response.json();
}

const orgQuery = `
  query($login: String!) {
    organization(login: $login) {
      name
      login
      description
      websiteUrl
      location
      repositories(first: 100, privacy: PUBLIC, orderBy: { field: STARGAZERS, direction: DESC }) {
        totalCount
        nodes {
          name
          description
          stargazerCount
          forkCount
          isArchived
          isFork
          updatedAt
          primaryLanguage { name color }
          languages(first: 10) { edges { size node { name color } } }
          issues(states: OPEN) { totalCount }
          pullRequests(states: OPEN) { totalCount }
        }
      }
    }
  }
`;

const org = (await graphql(orgQuery, { login: ORG })).organization;
const orgInfo = (await rest(`/orgs/${ORG}`)) ?? {};
const followers = orgInfo.followers ?? 0;

let members = '—';
try {
  const memberData = await graphql(
    `query($login: String!) { organization(login: $login) { membersWithRole { totalCount } } }`,
    { login: ORG }
  );
  members = String(memberData.organization.membersWithRole.totalCount);
} catch {
  // Reading organization membership needs a token with read:org.
}

const repos = org.repositories.nodes;
// The .github repository only holds the profile README and its telemetry, so
// it is excluded from the repository leaderboard only.
const projectRepos = repos.filter((repo) => repo.name !== '.github');

let privateRepos = '—';
let privateRepoNodes = [];
try {
  const privateData = await graphql(
    `query($login: String!) { organization(login: $login) { repositories(first: 100, privacy: PRIVATE) { totalCount nodes { name isArchived isFork stargazerCount forkCount languages(first: 10) { edges { size node { name color } } } issues(states: OPEN) { totalCount } pullRequests(states: OPEN) { totalCount } } } } }`,
    { login: ORG }
  );
  privateRepos = String(privateData.organization.repositories.totalCount);
  privateRepoNodes = privateData.organization.repositories.nodes;
} catch {
  // Reading private repos needs a token with organization access.
}
const commitSources = [
  ...repos.map((repo) => ({ name: repo.name, isArchived: repo.isArchived, isPrivate: false })),
  ...privateRepoNodes.map((repo) => ({ name: repo.name, isArchived: repo.isArchived, isPrivate: true })),
];
const publicRepos = org.repositories.totalCount;
const totalRepos = privateRepos === '—' ? String(publicRepos) : String(publicRepos + Number(privateRepos));
const allRepos = [...repos, ...privateRepoNodes];
const repoCount = org.repositories.totalCount;
const stars = allRepos.reduce((sum, repo) => sum + repo.stargazerCount, 0);
const forks = allRepos.reduce((sum, repo) => sum + repo.forkCount, 0);
const openIssues = allRepos.reduce((sum, repo) => sum + repo.issues.totalCount, 0);
const openPRs = allRepos.reduce((sum, repo) => sum + repo.pullRequests.totalCount, 0);

const languageMap = new Map();
for (const repo of allRepos.filter((item) => !item.isFork)) {
  for (const edge of repo.languages.edges) {
    const entry = languageMap.get(edge.node.name) ?? { size: 0, color: edge.node.color };
    entry.size += edge.size;
    languageMap.set(edge.node.name, entry);
  }
}
const languages = [...languageMap.entries()]
  .map(([name, value]) => ({ name, ...value }))
  .sort((a, b) => b.size - a.size)
  .slice(0, 5);
const languageTotal = languages.reduce((sum, lang) => sum + lang.size, 0) || 1;

const since = new Date(Date.now() - 30 * 86400000).toISOString();
const commitDates = (
  await Promise.all(
    commitSources
      .filter((repo) => !repo.isArchived)
      .map(async (repo) => {
        const list = await rest(`/repos/${ORG}/${repo.name}/commits?since=${since}&per_page=100`);
        if (!Array.isArray(list)) return [];
        return list.map((item) => item.commit?.author?.date?.slice(0, 10)).filter(Boolean);
      })
  )
).flat();
const total30 = commitDates.length;

async function repoContributors(repo) {
  const counts = new Map();
  if (repo.isArchived) return counts;
  for (let page = 1; page <= 5; page += 1) {
    const list = await rest(`/repos/${ORG}/${repo.name}/commits?per_page=100&page=${page}`);
    if (!Array.isArray(list) || list.length === 0) break;
    for (const item of list) {
      const who = item.author?.login || item.commit?.author?.email || item.commit?.author?.name;
      if (who) counts.set(who, (counts.get(who) ?? 0) + 1);
    }
    if (list.length < 100) break;
  }
  return counts;
}
const contributorTotals = new Map();
const contributorRepos = new Map();
const contributorPrivate = new Map();
const repoCommitCounts = new Map();
let totalCommitsAll = 0;
for (const repo of commitSources) {
  const counts = await repoContributors(repo);
  let repoTotal = 0;
  for (const [who, amount] of counts) {
    repoTotal += amount;
    contributorTotals.set(who, (contributorTotals.get(who) ?? 0) + amount);
    if (repo.isPrivate) {
      contributorPrivate.set(who, (contributorPrivate.get(who) ?? 0) + amount);
    } else {
      const perRepo = contributorRepos.get(who) ?? new Map();
      perRepo.set(repo.name, (perRepo.get(repo.name) ?? 0) + amount);
      contributorRepos.set(who, perRepo);
    }
  }
  totalCommitsAll += repoTotal;
  if (!repo.isPrivate) repoCommitCounts.set(repo.name, repoTotal);
}
for (const who of [...contributorTotals.keys()]) {
  if (who.endsWith('[bot]') || who === 'github-actions') {
    contributorTotals.delete(who);
    contributorRepos.delete(who);
  }
}
const contributors = contributorTotals.size;
const leaderboard = [...contributorTotals.entries()]
  .map(([login, commits]) => {
    const privateCommits = contributorPrivate.get(login) ?? 0;
    const perRepo = [...(contributorRepos.get(login) ?? new Map()).entries()].sort((a, b) => b[1] - a[1]);
    const [topRepo, topCommits] = perRepo[0] ?? (privateCommits ? ['private repos', privateCommits] : ['—', 0]);
    return { login, commits, topRepo, topCommits, privateCommits };
  })
  .sort((a, b) => b.commits - a.commits);

const repoLeaderboard = projectRepos
  .map((repo) => ({
    name: repo.name,
    commits: repoCommitCounts.get(repo.name) ?? 0,
    stars: repo.stargazerCount,
    forks: repo.forkCount,
  }))
  .sort((a, b) => b.commits - a.commits || b.stars - a.stars || b.forks - a.forks);

const dayKeys = [];
for (let offset = 29; offset >= 0; offset -= 1) {
  dayKeys.push(new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10));
}
const daily = Object.fromEntries(dayKeys.map((key) => [key, 0]));
for (const date of commitDates) {
  if (daily[date] !== undefined) daily[date] += 1;
}

const stamp = new Date().toISOString().slice(0, 10);

const MONO = "Consolas, 'SFMono-Regular', monospace";
const C = {
  bg: '#0b1220',
  bar: '#111c2e',
  stroke: '#223049',
  grid: 'rgba(238,240,245,0.05)',
  text: '#eef0f5',
  text2: '#a3a9b8',
  text3: '#7a8296',
  accent: ACCENT,
  green: '#4cc38a',
  gold: '#d9a441',
  purple: '#a78bfa',
};

function svg(w, h, aria, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${esc(aria)}">
  <rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="14" fill="${C.bg}" stroke="${C.stroke}"/>
${body}
</svg>
`;
}

function terminalBar(w, title, meta = '') {
  const metaText = meta
    ? `<text x="${w - 24}" y="28" text-anchor="end" fill="${C.text3}" font-family="${MONO}" font-size="11">${esc(meta)}</text>`
    : '';
  return `  <rect x="1" y="1" width="${w - 2}" height="44" rx="14" fill="${C.bar}"/>
  <rect x="1" y="29" width="${w - 2}" height="16" fill="${C.bar}"/>
  <line x1="1" y1="45.5" x2="${w - 1}" y2="45.5" stroke="${C.stroke}"/>
  <circle cx="26" cy="23" r="6" fill="#ff5f57"/>
  <circle cx="48" cy="23" r="6" fill="#febc2e"/>
  <circle cx="70" cy="23" r="6" fill="#28c840"/>
  <text x="96" y="28" fill="${C.text3}" font-family="${MONO}" font-size="13">${esc(title)}</text>
  ${metaText}`;
}

// --------------------------------------------------------------- banner
function bannerSvg(mobile) {
  const signal = `${totalRepos} repos · ${stars} stars · ${members} members · ${contributors} contributors`;
  if (mobile) {
    return svg(440, 280, `Live telemetry banner for ${org.name}`, `  ${terminalBar(440, `${org.login.toLowerCase()}@github`)}
  <g font-family="${MONO}">
    <text x="20" y="76" fill="${C.accent}" font-size="13">$ whoami</text>
    <text x="20" y="100" fill="${C.text}" font-size="18" font-weight="500">${esc(org.name)}</text>
    <text x="20" y="128" fill="${C.accent}" font-size="13">$ mission</text>
    <text x="20" y="148" fill="${C.text2}" font-size="12">${esc(TAGLINE)}</text>
    <text x="20" y="178" fill="${C.accent}" font-size="13">$ signal</text>
    <text x="20" y="198" fill="${C.text3}" font-size="11">${esc(`${totalRepos} repos · ${stars} stars · ${followers} followers`)}</text>
    <text x="20" y="216" fill="${C.text3}" font-size="11">${esc(`${members} members · ${contributors} contributors`)}</text>
    <text x="20" y="244" fill="${C.accent}" font-size="13">$ status</text>
    <text x="20" y="262" fill="${C.text3}" font-size="11">${esc(`${total30} commits · last 30 days`)}</text>
  </g>`);
  }
  return svg(960, 220, `Live telemetry banner for ${org.name}`, `  <g stroke="${C.grid}" stroke-width="1">
    ${Array.from({ length: 16 }, (_, i) => `<line x1="${i * 60 + 28}" y1="45" x2="${i * 60 + 28}" y2="176"/>`).join('\n    ')}
    ${Array.from({ length: 4 }, (_, i) => `<line x1="28" y1="${i * 43 + 46}" x2="932" y2="${i * 43 + 46}"/>`).join('\n    ')}
  </g>
  <rect x="-320" y="45" width="240" height="131" fill="rgba(90,209,216,0.05)">
    <animateTransform attributeName="transform" type="translate" from="0 0" to="1280 0" dur="9s" repeatCount="indefinite"/>
  </rect>
  ${terminalBar(960, `${org.login.toLowerCase()}@github: ~/profile`)}
  <g font-family="${MONO}">
    <text x="30" y="92" fill="${C.accent}" font-size="16">$ whoami</text>
    <text x="150" y="94" fill="${C.text}" font-size="28" font-weight="500">${esc(org.name)}</text>
    <line x1="150" y1="100" x2="430" y2="100" stroke="${C.accent}" stroke-width="1" opacity="0.35"/>
    <text x="30" y="130" fill="${C.accent}" font-size="16">$ mission</text>
    <text x="150" y="130" fill="${C.text2}" font-size="16">${esc(TAGLINE)}</text>
    <text x="30" y="164" fill="${C.accent}" font-size="16">$ signal</text>
    <text x="150" y="164" fill="${C.text2}" font-size="16">${esc(signal)}</text>
    <text x="30" y="198" fill="${C.accent}" font-size="16">$ status</text>
    <text x="150" y="198" fill="${C.text3}" font-size="13">${esc(`${total30} commits · last 30 days · ${languages.length} languages`)}</text>
  </g>`);
}

// ---------------------------------------------------------------- stats
const statCells = [
  [totalRepos, 'total repos', 'public + private', C.accent],
  [String(repoCount), 'public repos', 'visible', C.accent],
  [privateRepos, 'private repos', 'members only', C.gold],
  [String(stars), 'stars', 'across projects', C.gold],
  [String(forks), 'forks', 'community', C.green],
  [String(followers), 'followers', 'on GitHub', C.purple],
  [String(members), 'members', 'organization', C.text],
  [String(contributors), 'contributors', 'public commits', C.text2],
  [String(total30), 'commits · 30d', 'activity', C.text2],
  [String(openIssues), 'open issues', 'all repos', C.text],
  [String(openPRs), 'open PRs', 'all repos', C.text2],
  [String(languages.length), 'languages', 'all repos', C.accent],
  [String(totalCommitsAll), 'total commits', 'all time · all repos', C.green],
];

function statsSvg(mobile) {
  if (mobile) {
    const cells = statCells.map(([value, label, sub, color], index) => {
      const lastOdd = statCells.length % 2 === 1 && index === statCells.length - 1;
      const x = lastOdd ? 220 : index % 2 === 0 ? 110 : 330;
      const y = 92 + Math.floor(index / 2) * 104;
      return `    <g text-anchor="middle" font-family="${MONO}">
      <text x="${x}" y="${y}" fill="${color}" font-size="34" font-weight="500">${esc(value)}</text>
      <text x="${x}" y="${y + 23}" fill="${C.text2}" font-size="14">${esc(label)}</text>
      <text x="${x}" y="${y + 40}" fill="${C.text3}" font-size="11">${esc(sub)}</text>
    </g>`;
    });
    return svg(440, 780, `Live organization statistics for ${org.name}`, `  ${terminalBar(440, '~/stats')}
  <line x1="220" y1="46" x2="220" y2="780" stroke="${C.grid}"/>
${[150, 254, 358, 462, 566, 670].map((y) => `  <line x1="20" y1="${y}" x2="420" y2="${y}" stroke="${C.grid}"/>`).join('\n')}
${cells.join('\n')}`);
  }
  const cells = statCells.map(([value, label, sub, color], index) => {
    const lastOdd = statCells.length % 4 !== 0 && index === statCells.length - 1;
    const x = lastOdd ? 460 : 115 + (index % 4) * 230;
    const y = 105 + Math.floor(index / 4) * 105;
    return `    <g text-anchor="middle" font-family="${MONO}">
      <text x="${x}" y="${y}" fill="${color}" font-size="36" font-weight="500">${esc(value)}</text>
      <text x="${x}" y="${y + 25}" fill="${C.text2}" font-size="13">${esc(label)}</text>
      <text x="${x}" y="${y + 44}" fill="${C.text3}" font-size="10">${esc(sub)}</text>
    </g>`;
  });
  return svg(920, 480, `Live organization statistics for ${org.name}`, `  ${terminalBar(920, '~/stats --live', `refreshed ${stamp}`)}
${[230, 460, 690].map((x) => `  <line x1="${x}" y1="46" x2="${x}" y2="480" stroke="${C.grid}"/>`).join('\n')}
${[165, 270, 375].map((y) => `  <line x1="20" y1="${y}" x2="900" y2="${y}" stroke="${C.grid}"/>`).join('\n')}
${cells.join('\n')}`);
}

// ------------------------------------------------------------- activity
function niceMax(value) {
  if (value <= 4) return 4;
  const power = Math.pow(10, Math.floor(Math.log10(value)));
  const normalized = value / power;
  const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return step * power;
}

function activitySvg(mobile) {
  const counts = dayKeys.map((key) => daily[key]);
  const max = niceMax(Math.max(1, ...counts));
  const w = mobile ? 440 : 920;
  const h = 250;
  const x0 = mobile ? 38 : 58;
  const x1 = w - 26;
  const yT = 82;
  const yB = 192;
  const slot = (x1 - x0) / counts.length;
  const barWidth = mobile ? 8 : 18;
  const bars = counts.map((value, index) => {
    const x = x0 + index * slot + (slot - barWidth) / 2;
    const height = value === 0 ? 2 : Math.max(3, (value / max) * (yB - yT));
    return `<rect x="${x.toFixed(1)}" y="${(yB - height).toFixed(1)}" width="${barWidth}" height="${height.toFixed(1)}" rx="3" fill="${value === 0 ? '#151d2b' : C.accent}"/>`;
  }).join('\n  ');
  const gridLines = [0, 1, 2, 3].map((step) => {
    const value = (max / 3) * step;
    const y = yB - (value / max) * (yB - yT);
    return `<line x1="${x0}" y1="${y.toFixed(1)}" x2="${x1}" y2="${y.toFixed(1)}" stroke="${C.grid}"/>
    <text x="${x0 - 8}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="${C.text3}" font-family="${MONO}" font-size="${mobile ? 9 : 10}">${Math.round(value)}</text>`;
  });
  const every = mobile ? 7 : 5;
  const xLabels = dayKeys.map((key, index) => {
    if (index % every !== 0 && index !== dayKeys.length - 1) return '';
    const date = new Date(`${key}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: '2-digit', timeZone: 'UTC' });
    return `<text x="${(x0 + index * slot + slot / 2).toFixed(1)}" y="${yB + 20}" text-anchor="middle" fill="${C.text3}" font-family="${MONO}" font-size="${mobile ? 9 : 10}">${esc(date)}</text>`;
  }).join('\n    ');
  return svg(w, h, `Live 30-day commit activity for ${org.name}`, `  ${terminalBar(w, '~/activity --commits', mobile ? '' : `${total30} commits · last 30 days`)}
  ${gridLines.join('\n  ')}
  ${bars}
  ${xLabels}
  ${mobile ? `<text x="20" y="${h - 12}" fill="${C.text3}" font-family="${MONO}" font-size="10">${esc(`${total30} commits · last 30 days`)}</text>` : ''}`);
}

// -------------------------------------------------------------- languages
function langsSvg(mobile) {
  const rows = languages.length
    ? languages
    : [{ name: 'No public language data', size: 1, color: C.text3 }];
  if (mobile) {
    return svg(440, 300, `Top languages for ${org.name}`, `  ${terminalBar(440, '~/languages')}
  ${rows.map((lang, index) => {
    const y = 84 + index * 42;
    const pct = Math.round((lang.size / languageTotal) * 100);
    const width = Math.max(4, (lang.size / languageTotal) * 396);
    return `<g font-family="${MONO}">
    <text x="20" y="${y}" fill="${C.text2}" font-size="13">${esc(lang.name)}</text>
    <text x="420" y="${y}" text-anchor="end" fill="${C.text3}" font-size="12">${pct}%</text>
    <rect x="20" y="${y + 8}" width="400" height="9" rx="4" fill="#151d2b"/>
    <rect x="20" y="${y + 8}" width="${width.toFixed(1)}" height="9" rx="4" fill="${esc(lang.color || C.accent)}"/>
  </g>`;
  }).join('\n  ')}`);
  }
  return svg(920, 240, `Top languages for ${org.name}`, `  ${terminalBar(920, '~/languages --by-size', `${languages.length} languages`)}
  ${rows.map((lang, index) => {
    const y = 82 + index * 34;
    const pct = Math.round((lang.size / languageTotal) * 100);
    const width = Math.max(4, (lang.size / languageTotal) * 600);
    return `<g font-family="${MONO}">
    <text x="24" y="${y}" fill="${C.text2}" font-size="12">${esc(lang.name)}</text>
    <rect x="170" y="${y - 10}" width="600" height="11" rx="4" fill="#151d2b"/>
    <rect x="170" y="${y - 10}" width="${width.toFixed(1)}" height="11" rx="4" fill="${esc(lang.color || C.accent)}"/>
    <text x="800" y="${y}" fill="${C.text3}" font-size="11">${pct}%</text>
  </g>`;
  }).join('\n  ')}`);
}

// ---------------------------------------------------------- contributors
function contributorsSvg(mobile) {
  const rows = leaderboard.slice(0, mobile ? 6 : 8);
  const max = Math.max(1, ...rows.map((row) => row.commits));
  const w = mobile ? 440 : 920;
  const h = rows.length ? 60 + rows.length * (mobile ? 52 : 38) + 16 : 150;
  const rankColors = [C.accent, C.gold, C.green];
  const body = rows.length
    ? rows.map((row, index) => {
      const color = rankColors[index] ?? C.text2;
      const repoLine = row.topRepo === 'private repos'
        ? `private repos · ${row.topCommits} commits`
        : `${row.topRepo} · ${row.topCommits} there${row.privateCommits ? ` · ${row.privateCommits} private` : ''}`;
      if (mobile) {
        const y = 84 + index * 52;
        const barWidth = Math.max(4, (row.commits / max) * 400);
        return `<g font-family="${MONO}">
      <text x="20" y="${y}" fill="${color}" font-size="11">#${index + 1}</text>
      <text x="48" y="${y}" fill="${C.text}" font-size="14">${esc(row.login)}</text>
      <text x="420" y="${y}" text-anchor="end" fill="${C.text2}" font-size="12">${row.commits} commits</text>
      <text x="48" y="${y + 15}" fill="${C.text3}" font-size="10">${esc(repoLine)}</text>
      <rect x="20" y="${y + 22}" width="400" height="6" rx="3" fill="#151d2b"/>
      <rect x="20" y="${y + 22}" width="${barWidth.toFixed(1)}" height="6" rx="3" fill="${color}"/>
    </g>`;
      }
      const y = 84 + index * 38;
      const barWidth = Math.max(4, (row.commits / max) * 420);
      return `<g font-family="${MONO}">
      <text x="24" y="${y}" fill="${color}" font-size="12">#${index + 1}</text>
      <text x="60" y="${y}" fill="${C.text}" font-size="14">${esc(row.login)}</text>
      <text x="60" y="${y + 14}" fill="${C.text3}" font-size="10">${esc(repoLine)}</text>
      <rect x="330" y="${y - 10}" width="420" height="8" rx="4" fill="#151d2b"/>
      <rect x="330" y="${y - 10}" width="${barWidth.toFixed(1)}" height="8" rx="4" fill="${color}"/>
      <text x="880" y="${y}" text-anchor="end" fill="${C.text2}" font-size="12">${row.commits}</text>
    </g>`;
    }).join('\n  ')
    : `<text x="${w / 2}" y="110" text-anchor="middle" fill="${C.text3}" font-family="${MONO}" font-size="12">No public commits yet</text>`;
  return svg(w, h, `Contributor leaderboard for ${org.name}`, `  ${terminalBar(w, '~/contributors --leaderboard', `${contributors} contributors`)}
  ${body}`);
}

// ----------------------------------------------------------- repositories
function reposSvg(mobile) {
  const rows = repoLeaderboard.slice(0, mobile ? 6 : 8);
  const max = Math.max(1, ...rows.map((row) => row.commits));
  const w = mobile ? 440 : 920;
  const h = rows.length ? 60 + rows.length * (mobile ? 52 : 38) + 16 : 150;
  const rankColors = [C.accent, C.gold, C.green];
  const body = rows.length
    ? rows.map((row, index) => {
      const color = rankColors[index] ?? C.text2;
      const metrics = `${row.commits} commits · ${row.stars} stars · ${row.forks} forks`;
      if (mobile) {
        const y = 84 + index * 52;
        const barWidth = Math.max(4, (row.commits / max) * 400);
        return `<g font-family="${MONO}">
      <text x="20" y="${y}" fill="${color}" font-size="11">#${index + 1}</text>
      <text x="48" y="${y}" fill="${C.text}" font-size="14">${esc(row.name)}</text>
      <text x="48" y="${y + 15}" fill="${C.text3}" font-size="10">${esc(metrics)}</text>
      <rect x="20" y="${y + 22}" width="400" height="6" rx="3" fill="#151d2b"/>
      <rect x="20" y="${y + 22}" width="${barWidth.toFixed(1)}" height="6" rx="3" fill="${color}"/>
    </g>`;
      }
      const y = 84 + index * 38;
      const barWidth = Math.max(4, (row.commits / max) * 320);
      return `<g font-family="${MONO}">
      <text x="24" y="${y}" fill="${color}" font-size="12">#${index + 1}</text>
      <text x="60" y="${y}" fill="${C.text}" font-size="14">${esc(row.name)}</text>
      <rect x="330" y="${y - 10}" width="320" height="8" rx="4" fill="#151d2b"/>
      <rect x="330" y="${y - 10}" width="${barWidth.toFixed(1)}" height="8" rx="4" fill="${color}"/>
      <text x="880" y="${y}" text-anchor="end" fill="${C.text3}" font-size="10">${esc(metrics)}</text>
    </g>`;
    }).join('\n  ')
    : `<text x="${w / 2}" y="110" text-anchor="middle" fill="${C.text3}" font-family="${MONO}" font-size="12">No public repositories yet</text>`;
  return svg(w, h, `Repository leaderboard for ${org.name}`, `  ${terminalBar(w, '~/repositories --leaderboard', `${repoCount} repos`)}
  ${body}`);
}

const files = {
  'banner.svg': bannerSvg(false),
  'banner-mobile.svg': bannerSvg(true),
  'stats.svg': statsSvg(false),
  'stats-mobile.svg': statsSvg(true),
  'activity.svg': activitySvg(false),
  'activity-mobile.svg': activitySvg(true),
  'langs.svg': langsSvg(false),
  'langs-mobile.svg': langsSvg(true),
  'contributors.svg': contributorsSvg(false),
  'contributors-mobile.svg': contributorsSvg(true),
  'repos.svg': reposSvg(false),
  'repos-mobile.svg': reposSvg(true),
};

for (const [name, content] of Object.entries(files)) {
  writeFileSync(join(ASSETS, name), content);
}

console.log(`Refreshed ${ORG} telemetry: ${totalRepos} repos (${repoCount} public, ${privateRepos} private), ${stars} stars, ${followers} followers, ${members} members, ${contributors} contributors, ${total30} commits/30d, ${languages.length} languages`);
console.log(`Leaderboard: ${leaderboard.slice(0, 5).map((row) => `${row.login} (${row.commits}, mostly ${row.topRepo})`).join(' | ')}`);
console.log(`Repos: ${repoLeaderboard.slice(0, 5).map((row) => `${row.name} (${row.commits}c ${row.stars}s ${row.forks}f)`).join(' | ')}`);
