// Count who lacks deepAnalysis (校準評級) and what input material each has.
// Usage (repo root):
//   node analysis-deep-batch/inventory.mjs                       # public catalog snapshot (revision 4)
//   node analysis-deep-batch/inventory.mjs --live <userdata.json> # read-only copy of the live document
// Writes analysis-deep-batch/inventory.v1.json (public fields only: no tag/desc/poem of custom people).
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { here, repo, loadPeople, loadSource } from './lib.mjs';

const args = {};
for (let i = 2; i < process.argv.length; i++) if (process.argv[i] === '--live') args.live = process.argv[++i];
const source = await loadSource(args);
const people = await loadPeople(source);

// "資料量" proxy: how often the name / title (often the personal name) appears in the
// repository's fixed-revision primary-text archive (29 books, Wikisource revisions).
const dir = resolve(repo, 'backend/static/data/history/archive-books');
const texts = [];
for (const f of (await readdir(dir)).filter(f => f.endsWith('.json'))) {
  const book = JSON.parse(await readFile(resolve(dir, f), 'utf8'));
  for (const d of book.documents) if (typeof d.text === 'string') texts.push({ book: f.replace('.json', ''), title: d.title, head: d.text.slice(0, 80), text: d.text });
}
const count = needle => {
  if (!needle || needle.length < 2) return 0;
  let n = 0;
  for (const t of texts) for (let at = t.text.indexOf(needle); at >= 0; at = t.text.indexOf(needle, at + needle.length)) n++;
  return n;
};
const ownChapter = names => texts.filter(t => names.some(n => n && n.length >= 2 && t.head.includes(n))).map(t => `${t.book}:${t.title}`).slice(0, 5);

const missing = people.filter(p => !p.has.deepAnalysis).map(p => {
  // The title is often a generic honour (太師、丞相); only use it when the name is a regnal
  // or posthumous label, where the title usually carries the personal name (漢武帝 → 劉徹).
  const regnal = /[帝王宗祖公后汗]$/.test(p.name);
  const names = [p.name.replace(/[（(].*$/, ''), regnal ? p.title : null].filter(n => n && /^[一-鿿]{2,5}$/.test(n));
  const hits = Math.max(0, ...names.map(count));
  return {
    id: p.id, name: p.name, type: p.type, dynasty: p.dynasty, rank: p.rank, title: p.title, record: p.record,
    inputsComplete: p.inputsComplete, hasAnalysis: p.has.analysis, hasSoulEssence: p.has.soulEssence, hasStats: p.has.stats,
    archiveMentions: hits, archiveChapterTitles: ownChapter(names),
  };
});
const by = (list, key) => Object.fromEntries(Object.entries(list.reduce((m, x) => (m[x[key]] = (m[x[key]] || 0) + 1, m), {})).sort((a, b) => b[1] - a[1]));
const bucket = n => n === 0 ? '0' : n < 10 ? '1-9' : n < 100 ? '10-99' : n < 1000 ? '100-999' : '1000+';
const out = {
  format: 'dynasty-deep-analysis-inventory', schemaVersion: 1,
  source: { kind: source.kind, label: source.label, revision: source.revision, sha256: source.sha256 },
  caveat: source.kind === 'catalog' ? 'Public catalog snapshot of 2026-10-10 (revision 4). The live document may have changed since; re-run with --live on a fresh read-only copy before any batch.' : 'Read-only copy of the live userdata document.',
  total: people.length,
  withDeepAnalysis: people.length - missing.length,
  missingDeepAnalysis: missing.length,
  missingByType: by(missing, 'type'),
  missingByRecord: by(missing, 'record'),
  missingInputsComplete: missing.filter(m => m.inputsComplete).length,
  missingWithAnalysis: missing.filter(m => m.hasAnalysis).length,
  missingByArchiveMentions: by(missing.map(m => ({ b: bucket(m.archiveMentions) })), 'b'),
  missingByDynasty: by(missing, 'dynasty'),
  missing,
};
await writeFile(resolve(here, 'inventory.v1.json'), JSON.stringify(out, null, 1) + '\n');
const { missing: _, missingByDynasty: __, ...summary } = out;
console.log(JSON.stringify(summary, null, 1));
