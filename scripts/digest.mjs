// Builds digests/YYYY/MM/YYYY-MM-DD.md from free, keyless sources and refreshes the README index.
import fs from 'node:fs';
import path from 'node:path';

const FORCE = process.env.FORCE_UPDATE === 'true';
const TOP_N = 10;
const MIN_SOURCES_OK = 2;
const MIN_ITEMS_TOTAL = 12;

const istParts = () => {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const [y, m, d] = f.split('-');
  return { y, m, d, iso: f };
};

async function getJson(url, { attempts = 4, headers = {} } = {}) {
  let last;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'daily-tech-digest/1.0', Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      last = err;
      if (i < attempts) await new Promise((r) => setTimeout(r, 2000 * 2 ** (i - 1)));
    }
  }
  throw new Error(`${new URL(url).host}: ${last.message} after ${attempts} attempts`);
}

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const mdText = (s) => clean(s).replace(/([\\`*_{}\[\]<>|])/g, '\\$1');
const validItem = (it) => it.title.length >= 3 && /^https:\/\//.test(it.url);

async function hackerNews() {
  const ids = (await getJson('https://hacker-news.firebaseio.com/v0/topstories.json')).slice(0, 30);
  const items = [];
  for (const id of ids) {
    if (items.length >= TOP_N) break;
    const it = await getJson(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, { attempts: 3 });
    if (!it || it.type !== 'story' || it.dead || it.deleted || !it.title) continue;
    items.push({ title: clean(it.title), url: it.url || `https://news.ycombinator.com/item?id=${id}`, meta: `${it.score} points · ${it.descendants ?? 0} comments · [discussion](https://news.ycombinator.com/item?id=${id})` });
  }
  return items;
}

async function devTo() {
  const list = await getJson('https://dev.to/api/articles?top=1&per_page=10');
  return list.map((a) => ({ title: clean(a.title), url: a.url, meta: `${a.public_reactions_count} reactions · by ${clean(a.user?.username)}` }));
}

async function githubRising() {
  const since = new Date(Date.now() - 7 * 86400e3).toISOString().slice(0, 10);
  const headers = process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
  const j = await getJson(`https://api.github.com/search/repositories?q=created:%3E${since}&sort=stars&order=desc&per_page=${TOP_N}`, { headers });
  return (j.items ?? []).map((r) => ({
    title: `${r.full_name}${r.description ? ': ' + clean(r.description).slice(0, 140) : ''}`,
    url: r.html_url,
    meta: `★ ${r.stargazers_count}${r.language ? ' · ' + r.language : ''}`,
  }));
}

const SOURCES = [
  { name: 'Hacker News', note: 'front page', fn: hackerNews },
  { name: 'GitHub', note: 'new repos from the last 7 days, by stars', fn: githubRising },
  { name: 'DEV Community', note: 'top articles of the day', fn: devTo },
];

function buildIndex(root) {
  const days = [];
  for (const y of fs.readdirSync(root).filter((n) => /^\d{4}$/.test(n))) {
    for (const m of fs.readdirSync(path.join(root, y)).filter((n) => /^\d{2}$/.test(n))) {
      for (const f of fs.readdirSync(path.join(root, y, m)).filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n))) {
        const body = fs.readFileSync(path.join(root, y, m, f), 'utf8');
        days.push({ date: f.slice(0, 10), rel: `digests/${y}/${m}/${f}`, count: (body.match(/^\d+\. /gm) || []).length });
      }
    }
  }
  days.sort((a, b) => b.date.localeCompare(a.date));
  const rows = days.slice(0, 30).map((d) => `- [${d.date}](${d.rel}): ${d.count} stories`).join('\n');
  return `# Daily Tech Digest

A small repo that writes itself. Every day a GitHub Action collects the top stories from free, keyless sources and commits a Markdown digest:

- **Hacker News**: current front page
- **GitHub**: fastest-growing new repositories of the past week (search API, sorted by stars)
- **DEV Community**: top articles of the day

Digests live in \`digests/YYYY/MM/YYYY-MM-DD.md\` (dates are IST). The workflow runs twice a day (07:43 and 15:07 IST); the second run does nothing if the day's digest already exists.

## Recent days

${rows}

_${days.length} digest${days.length === 1 ? '' : 's'} so far. Built with Node and no dependencies; see \`scripts/digest.mjs\`._
`;
}

async function main() {
  const { y, m, iso } = istParts();
  const root = 'digests';
  const file = path.join(root, y, m, `${iso}.md`);
  if (!FORCE && fs.existsSync(file)) {
    console.log(`Digest for ${iso} already exists. Skipping.`);
    return;
  }
  const results = [];
  for (const s of SOURCES) {
    try {
      const items = (await s.fn()).filter(validItem).slice(0, TOP_N);
      if (items.length < 3) throw new Error(`only ${items.length} usable items`);
      results.push({ ...s, items });
    } catch (err) {
      console.warn(`Source "${s.name}" failed: ${err.message}`);
    }
  }
  const total = results.reduce((a, r) => a + r.items.length, 0);
  if (results.length < MIN_SOURCES_OK || total < MIN_ITEMS_TOTAL) {
    throw new Error(`Refusing to write a thin digest: ${results.length}/${SOURCES.length} sources ok, ${total} items`);
  }
  const body = [`# Tech digest, ${iso}`, '', `Collected from ${results.map((r) => r.name).join(', ')}. Dates are IST.`, ''];
  for (const r of results) {
    body.push(`## ${r.name}`, `_${r.note}_`, '');
    r.items.forEach((it, i) => body.push(`${i + 1}. [${mdText(it.title)}](${it.url}): ${it.meta}`));
    body.push('');
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body.join('\n'), 'utf8');
  fs.writeFileSync('README.md', buildIndex(root), 'utf8');
  console.log(`Wrote ${file}: ${total} stories from ${results.length} sources.`);
}

main().catch((err) => { console.error(`FAILED: ${err.message}`); process.exit(1); });
