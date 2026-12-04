// Publishes checked 校準評級 drafts into the live userdata document (D1 `dynasty-data`).
// plan: only modifiedLegends[id].deepAnalysis is added, and only where it is missing; nothing else changes.
// plan-ranks: the suggested rank is applied the way the site's 套用 button does it (rank only); nothing else changes.
// No credentials: the SQL is run with the already-logged-in Wrangler, the way the original migration was.
//
//   node analysis-deep-batch/publish.mjs plan       --name N --labels probe-1,half-1,half-2 --before-meta M --before-chunks C
//   node analysis-deep-batch/publish.mjs plan-ranks --name N --labels probe-1,half-1,half-2 --before-meta M --before-chunks C [--skip 甲,乙]
//        → private/<N>/publish.sql (+ seed-local.sql for a local rehearsal), runs/<N>/dry-run.json
//   node analysis-deep-batch/publish.mjs verify --name N --after-meta M --after-chunks C [--local]
//        → runs/<N>/apply.json (or local-rehearsal.json): read-back equals the planned document
//
// Write order is safe even without a transaction: guard (document still at the planned-from version)
// → new chunks under a new version (invisible until switched) → switch metadata with a compare-and-swap
// → guard (switch happened, all chunks present) → delete old chunks.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { here, sha256, RANKS, loadStaticLegends } from './lib.mjs';

const { validateUserPatch, userSnapshot, USER_FIELDS } = await import(new URL('../cloudflare/src/contracts.mjs', import.meta.url));
const { MAX_DOCUMENT_BYTES } = await import(new URL('../cloudflare/src/d1-store.mjs', import.meta.url));

const json = v => JSON.stringify(v, null, 1) + '\n';
const readJson = async p => JSON.parse(await readFile(p, 'utf8'));
export const CHUNK_BYTES = 40 * 1024; // SQL escaping can double bytes; D1 caps one statement at 100 KB.
const DOC_ID = 'userdata';

// Same join as D1DocumentStore.read: metadata names the version, chunks are joined in order.
export function assemble(meta, chunks) {
  const m = meta[0].results.filter(r => r.id === DOC_ID);
  if (m.length !== 1) throw Error('userdata metadata missing');
  const rows = chunks[0].results;
  if (rows.length !== m[0].chunks || rows.some((r, i) => r.chunk_index !== i)) throw Error(`chunks ${rows.length} != ${m[0].chunks}`);
  const raw = rows.map(r => r.content).join('');
  return { meta: m[0], raw, doc: JSON.parse(raw) };
}

export function splitChunks(source, max = CHUNK_BYTES) {
  const out = []; let cur = '', size = 0;
  for (const ch of source) { // code points, never half a surrogate pair
    const n = Buffer.byteLength(ch, 'utf8');
    if (cur && size + n > max) { out.push(cur); cur = ''; size = 0; }
    cur += ch; size += n;
  }
  if (cur || !out.length) out.push(cur);
  return out;
}

const missing = v => typeof v !== 'string' || !v.trim();
const lit = s => `'${String(s).replace(/'/g, "''")}'`;

// before: the stored document. drafts: [{ id, text }]. Returns the new document; throws on any target
// that already has a deepAnalysis or is not in the library.
export function planDocument(before, drafts, libraryIds) {
  const ids = drafts.map(d => d.id);
  if (new Set(ids).size !== ids.length) throw Error('duplicate target');
  const mods = before.modifiedLegends || {};
  for (const d of drafts) {
    if (!libraryIds.has(d.id)) throw Error(`${d.id}: not in the library`);
    if (!missing(mods[d.id]?.deepAnalysis)) throw Error(`${d.id}: already has a deepAnalysis; refusing to overwrite`);
    if (missing(d.text)) throw Error(`${d.id}: empty draft`);
  }
  const nextMods = { ...mods };
  for (const d of drafts) nextMods[d.id] = { ...(mods[d.id] || {}), deepAnalysis: d.text };
  return { ...before, modifiedLegends: nextMods, revision: before.revision + 1 };
}

// Everything except the targets' deepAnalysis must be identical.
export function unaffectedEqual(before, after, ids) {
  const a = structuredClone(after), b = structuredClone(before);
  delete a.revision; delete b.revision;
  for (const id of ids) {
    const had = Object.hasOwn(before.modifiedLegends || {}, id);
    if (!a.modifiedLegends[id]) return false;
    if (had) { if (Object.hasOwn(b.modifiedLegends[id], 'deepAnalysis')) a.modifiedLegends[id].deepAnalysis = b.modifiedLegends[id].deepAnalysis; else delete a.modifiedLegends[id].deepAnalysis; }
    else { delete a.modifiedLegends[id].deepAnalysis; if (!Object.keys(a.modifiedLegends[id]).length) delete a.modifiedLegends[id]; }
  }
  return isDeepStrictEqual(a, b);
}

// The rank the site's 套用 panel would offer for this text (renderApplyPanel in backend/index.html).
export function siteSuggestedRank(text) {
  const m = text.match(/【建議定案】([\s\S]+)$/);
  const section = m ? m[1] : text.slice(-400);
  const r = section.match(/評級[：:]\*{0,2}\s*(.+?)(?=\s*(?:稱號|標籤|簡評|判詞)[：:]|[\n\r]|$)/);
  return r ? r[1].replace(/\*\*/g, '').trim() : null;
}

// changes: [{ id, from, to }]. Same writes as the site's applyDeepSuggestions with only 評級 ticked:
// a custom legend gets customLegends[i].rank, anyone else modifiedLegends[id].rank. Refuses when the rank the
// site shows now is not `from` (changed since the draft was written).
export function planRanks(before, changes, staticRank) {
  const ids = changes.map(c => c.id);
  if (new Set(ids).size !== ids.length) throw Error('duplicate target');
  const mods = before.modifiedLegends || {}, customs = before.customLegends || [];
  const next = { ...before, modifiedLegends: { ...mods }, revision: before.revision + 1 };
  if (before.customLegends) next.customLegends = [...customs];
  for (const c of changes) {
    if (!RANKS.includes(c.to)) throw Error(`${c.id}: ${c.to} is not a rank`);
    if (c.to === c.from) throw Error(`${c.id}: no change`);
    const ci = customs.findIndex(l => l.id === c.id);
    const baseRank = ci >= 0 ? customs[ci].rank : staticRank.get(c.id);
    if (baseRank === undefined) throw Error(`${c.id}: not in the library`);
    const shown = mods[c.id]?.rank || baseRank;
    if (shown !== c.from) throw Error(`${c.id}: the site shows ${shown}, the draft assumed ${c.from}`);
    if (ci >= 0) {
      if (mods[c.id]?.rank) throw Error(`${c.id}: custom legend with a modified rank; 套用 would not change what the site shows`);
      next.customLegends[ci] = { ...customs[ci], rank: c.to };
    } else next.modifiedLegends[c.id] = { ...(mods[c.id] || {}), rank: c.to };
  }
  return next;
}

// Everything except the targets' rank must be identical.
export function onlyRanksChanged(before, after, ids) {
  const a = structuredClone(after), b = structuredClone(before);
  delete a.revision; delete b.revision;
  const restore = (x, y) => { if (y && Object.hasOwn(y, 'rank')) x.rank = y.rank; else delete x.rank; };
  for (const id of ids) {
    const ai = (a.customLegends || []).findIndex(l => l.id === id);
    if (ai >= 0) { if (b.customLegends?.[ai]?.id !== id) return false; restore(a.customLegends[ai], b.customLegends[ai]); continue; }
    if (!a.modifiedLegends?.[id]) return false;
    const had = Object.hasOwn(b.modifiedLegends || {}, id);
    restore(a.modifiedLegends[id], b.modifiedLegends?.[id]);
    if (!had && !Object.keys(a.modifiedLegends[id]).length) delete a.modifiedLegends[id];
  }
  return isDeepStrictEqual(a, b);
}

export function buildSql({ oldVersion, oldRevision, oldChunks, newVersion, newRevision, chunks, timestamp }) {
  const guard = '_deep_analysis_publish_guard';
  const s = [
    '-- PRIVATE DATA. Generated by analysis-deep-batch/publish.mjs; never commit.',
    `CREATE TABLE IF NOT EXISTS ${guard} (step INTEGER PRIMARY KEY, ok INTEGER NOT NULL CHECK (ok = 1));`,
    `INSERT INTO ${guard} (step, ok) SELECT 1, CASE WHEN (SELECT COUNT(*) FROM workspace_documents WHERE id = ${lit(DOC_ID)} AND version = ${lit(oldVersion)} AND revision = ${oldRevision} AND chunks = ${oldChunks}) = 1 THEN 1 ELSE 0 END;`,
  ];
  chunks.forEach((c, i) => s.push(`INSERT INTO workspace_chunks (document_id, version, chunk_index, content) VALUES (${lit(DOC_ID)}, ${lit(newVersion)}, ${i}, ${lit(c)});`));
  s.push(`UPDATE workspace_documents SET revision = ${newRevision}, version = ${lit(newVersion)}, chunks = ${chunks.length}, updated_at = ${lit(timestamp)} WHERE id = ${lit(DOC_ID)} AND version = ${lit(oldVersion)};`);
  s.push(`INSERT INTO ${guard} (step, ok) SELECT 2, CASE WHEN (SELECT COUNT(*) FROM workspace_documents WHERE id = ${lit(DOC_ID)} AND version = ${lit(newVersion)} AND revision = ${newRevision}) = 1 AND (SELECT COUNT(*) FROM workspace_chunks WHERE document_id = ${lit(DOC_ID)} AND version = ${lit(newVersion)}) = ${chunks.length} THEN 1 ELSE 0 END;`);
  s.push(`DELETE FROM workspace_chunks WHERE document_id = ${lit(DOC_ID)} AND version <> ${lit(newVersion)} AND EXISTS (SELECT 1 FROM workspace_documents WHERE id = ${lit(DOC_ID)} AND version = ${lit(newVersion)});`);
  s.push(`DROP TABLE ${guard};`);
  return s.join('\n') + '\n';
}

async function libraryIds(doc) {
  return new Set([...(await loadStaticLegends()).map(l => l.id), ...doc.customLegends.map(l => l.id)]);
}

// The rank the site shows (refreshData: modifiedLegends overrides static and custom legends alike).
export function shownRank(doc, staticRank, id) {
  const custom = (doc.customLegends || []).find(l => l.id === id);
  return doc.modifiedLegends?.[id]?.rank || (custom ? custom.rank : staticRank.get(id));
}

// Suggested rank changes from the checked drafts. The live deepAnalysis must offer the same rank in the
// site's 套用 panel, so what is applied is exactly what pressing 套用 would apply.
async function collectRankChanges(labels, doc) {
  const out = [];
  for (const label of labels) {
    const manifest = await readJson(resolve(here, 'runs', label, 'manifest.json'));
    const check = await readJson(resolve(here, 'runs', label, 'check.json'));
    for (const item of manifest.items) {
      const c = check.results.find(r => r.id === item.id);
      if (!c?.ok) throw Error(`${label} ${item.name}: check did not pass`);
      if (!c.facts.rankChange) continue;
      const [from, to] = c.facts.rankChange.split(' → ');
      if (c.facts.verdict?.rank !== to) throw Error(`${label} ${item.name}: verdict ${c.facts.verdict?.rank} != ${to}`);
      const live = siteSuggestedRank(doc.modifiedLegends?.[item.id]?.deepAnalysis ?? '');
      if (live !== to) throw Error(`${label} ${item.name}: the site's 套用 panel would offer ${live}, not ${to}`);
      out.push({ id: item.id, name: item.name, label, from, to });
    }
  }
  return out;
}

// Shared by plan and plan-ranks: the site's own save validation, chunking, SQL for production and for a local rehearsal.
async function writePlan({ meta, raw, before, after, privDir }) {
  const patch = Object.fromEntries(USER_FIELDS.filter(k => Object.hasOwn(after, k)).map(k => [k, after[k]]));
  validateUserPatch({ ...patch, revision: before.revision });
  userSnapshot(after);
  const source = JSON.stringify(after);
  if (Buffer.byteLength(source) > MAX_DOCUMENT_BYTES) throw Error('document over 32 MiB');
  const chunks = splitChunks(source);
  if (chunks.join('') !== source) throw Error('chunking lost data');
  const plan = { oldVersion: meta.version, oldRevision: meta.revision, oldChunks: meta.chunks, newVersion: randomUUID(), newRevision: after.revision, chunks, timestamp: new Date().toISOString() };
  await mkdir(privDir, { recursive: true });
  await writeFile(resolve(privDir, 'publish.sql'), buildSql(plan));
  await writeFile(resolve(privDir, 'planned-after.json'), source);
  // Local rehearsal: the same before-document under the same version, chunked the same way.
  const seed = splitChunks(raw);
  await writeFile(resolve(privDir, 'seed-local.sql'), [
    `INSERT INTO workspace_documents (id, revision, version, chunks, updated_at) VALUES (${lit(DOC_ID)}, ${meta.revision}, ${lit(meta.version)}, ${seed.length}, ${lit(meta.updated_at)});`,
    ...seed.map((c, i) => `INSERT INTO workspace_chunks (document_id, version, chunk_index, content) VALUES (${lit(DOC_ID)}, ${lit(meta.version)}, ${i}, ${lit(c)});`)].join('\n') + '\n');
  // The rehearsal seeds the before-document in seed.length chunks, so its guard must expect that count.
  await writeFile(resolve(privDir, 'publish-local.sql'), buildSql({ ...plan, oldChunks: seed.length }));
  return { plan, source, chunks };
}

async function collectDrafts(labels) {
  const out = [];
  for (const label of labels) {
    const manifest = await readJson(resolve(here, 'runs', label, 'manifest.json'));
    const check = await readJson(resolve(here, 'runs', label, 'check.json'));
    for (const item of manifest.items) {
      const c = check.results.find(r => r.id === item.id);
      if (!c?.ok) throw Error(`${label} ${item.name}: check did not pass`);
      const file = resolve(here, 'drafts', label, `${item.id}.deepAnalysis.md`);
      const raw = await readFile(file, 'utf8');
      if (sha256(raw) !== item.result.draftSha256) throw Error(`${label} ${item.name}: draft file differs from its record`);
      const text = raw.replace(/\r\n/g, '\n').trim();
      out.push({ id: item.id, name: item.name, label, draftSha256: item.result.draftSha256, text, storedSha256: sha256(text), rankChange: c.facts.rankChange,
        unverifiedQuotes: (c.facts.quotes || []).filter(q => q.status === 'unverified').length, edited: Boolean(item.result.edits?.length) });
    }
  }
  return out;
}

async function main() {
const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = n => { const i = argv.indexOf(`--${n}`); return i < 0 ? undefined : argv[i + 1]; };
const name = opt('name');
if (!cmd || !name || !/^[a-z0-9-]{1,40}$/.test(name)) { console.error('usage: publish.mjs <plan|plan-ranks|verify> --name <a-z0-9-> ...'); process.exit(2); }
const runDir = resolve(here, 'runs', name), privDir = resolve(here, 'private', name);
if (cmd === 'plan') {
  if (existsSync(resolve(runDir, 'dry-run.json'))) throw Error(`runs/${name}/dry-run.json exists; use a new --name`);
  const labels = opt('labels').split(',');
  const { meta, raw, doc: before } = assemble(await readJson(opt('before-meta')), await readJson(opt('before-chunks')));
  if (meta.revision !== before.revision) throw Error('metadata revision differs from the document');
  const drafts = await collectDrafts(labels);
  const after = planDocument(before, drafts, await libraryIds(before));
  if (!unaffectedEqual(before, after, drafts.map(d => d.id))) throw Error('something besides the targets changed');
  const { plan, source, chunks } = await writePlan({ meta, raw, before, after, privDir });
  await mkdir(runDir, { recursive: true });
  const report = {
    format: 'dynasty-deep-analysis-publish', schemaVersion: 1, mode: 'dry-run', name, plannedAt: plan.timestamp,
    field: 'modifiedLegends[id].deepAnalysis', onlyAddsMissing: true, labels,
    before: { revision: meta.revision, version: meta.version, chunks: meta.chunks, updatedAt: meta.updated_at, sha256: sha256(raw), bytes: Buffer.byteLength(raw) },
    after: { revision: plan.newRevision, version: plan.newVersion, chunks: chunks.length, sha256: sha256(source), bytes: Buffer.byteLength(source) },
    targets: drafts.length, unaffectedContentEqual: true, websiteValidationPassed: true,
    rankChangesNotApplied: drafts.filter(d => d.rankChange).length,
    unverifiedQuotes: { drafts: drafts.filter(d => d.unverifiedQuotes).length, quotes: drafts.reduce((s, d) => s + d.unverifiedQuotes, 0) },
    ownerDecision: opt('owner-decision') || null,
    people: drafts.map(({ id, name, label, draftSha256, storedSha256, edited }) => ({ id, name, label, draftSha256, storedSha256, edited })),
  };
  await writeFile(resolve(runDir, 'dry-run.json'), json(report));
  console.log(JSON.stringify({ targets: report.targets, before: report.before.revision, after: report.after.revision, chunks: chunks.length, bytes: report.after.bytes, sql: `private/${name}/publish.sql` }));
} else if (cmd === 'plan-ranks') {
  if (existsSync(resolve(runDir, 'dry-run.json'))) throw Error(`runs/${name}/dry-run.json exists; use a new --name`);
  const labels = opt('labels').split(',');
  const skip = (opt('skip') || '').split(',').filter(Boolean);
  const { meta, raw, doc: before } = assemble(await readJson(opt('before-meta')), await readJson(opt('before-chunks')));
  if (meta.revision !== before.revision) throw Error('metadata revision differs from the document');
  const staticRank = new Map((await loadStaticLegends()).map(l => [l.id, l.rank]));
  const suggested = await collectRankChanges(labels, before);
  for (const n of skip) if (!suggested.some(s => s.name === n)) throw Error(`--skip ${n}: not among the suggested changes`);
  const changes = suggested.filter(s => !skip.includes(s.name));
  const after = planRanks(before, changes, staticRank);
  if (!onlyRanksChanged(before, after, changes.map(c => c.id))) throw Error('something besides the targets\' rank changed');
  if (changes.some(c => shownRank(after, staticRank, c.id) !== c.to)) throw Error('a planned rank would not show on the site');
  const { plan, source, chunks } = await writePlan({ meta, raw, before, after, privDir });
  await mkdir(runDir, { recursive: true });
  const isCustom = id => (before.customLegends || []).some(l => l.id === id);
  const report = {
    format: 'dynasty-deep-analysis-publish', schemaVersion: 1, mode: 'dry-run', name, plannedAt: plan.timestamp,
    field: 'rank', appliedAs: 'site 套用 with only 評級 ticked: customLegends[i].rank for custom legends, modifiedLegends[id].rank otherwise', labels,
    before: { revision: meta.revision, version: meta.version, chunks: meta.chunks, updatedAt: meta.updated_at, sha256: sha256(raw), bytes: Buffer.byteLength(raw) },
    after: { revision: plan.newRevision, version: plan.newVersion, chunks: chunks.length, sha256: sha256(source), bytes: Buffer.byteLength(source) },
    targets: changes.length, up: changes.filter(c => RANKS.indexOf(c.to) < RANKS.indexOf(c.from)).length, down: changes.filter(c => RANKS.indexOf(c.to) > RANKS.indexOf(c.from)).length,
    onlyRankChanged: true, websiteValidationPassed: true, ownerDecision: opt('owner-decision') || null,
    people: changes.map(c => ({ ...c, record: isCustom(c.id) ? 'customLegends' : 'modifiedLegends' })),
    skipped: suggested.filter(s => skip.includes(s.name)),
  };
  await writeFile(resolve(runDir, 'dry-run.json'), json(report));
  console.log(JSON.stringify({ targets: report.targets, up: report.up, down: report.down, skipped: report.skipped.map(s => s.name), custom: report.people.filter(p => p.record === 'customLegends').length, before: report.before.revision, after: report.after.revision, chunks: chunks.length, sql: `private/${name}/publish.sql` }));
} else if (cmd === 'verify') {
  const local = argv.includes('--local');
  const dry = await readJson(resolve(runDir, 'dry-run.json'));
  const { meta, raw, doc } = assemble(await readJson(opt('after-meta')), await readJson(opt('after-chunks')));
  const planned = await readFile(resolve(privDir, 'planned-after.json'), 'utf8');
  const staticRank = dry.field === 'rank' ? new Map((await loadStaticLegends()).map(l => [l.id, l.rank])) : null;
  const v = {
    versionMatches: meta.version === dry.after.version, revisionMatches: meta.revision === dry.after.revision && doc.revision === dry.after.revision,
    documentEqualsPlan: raw === planned, sha256: sha256(raw),
    targetsStored: dry.field === 'rank'
      ? dry.people.filter(p => shownRank(doc, staticRank, p.id) === p.to).length
      : dry.people.filter(p => sha256(doc.modifiedLegends[p.id]?.deepAnalysis ?? '') === p.storedSha256).length,
  };
  v.passed = v.versionMatches && v.revisionMatches && v.documentEqualsPlan && v.sha256 === dry.after.sha256 && v.targetsStored === dry.targets;
  const out = { format: 'dynasty-deep-analysis-publish', schemaVersion: 1, mode: local ? 'local-rehearsal' : 'apply', name, verifiedAt: new Date().toISOString(),
    dryRunSha256: sha256(await readFile(resolve(runDir, 'dry-run.json'), 'utf8')), readBack: { revision: meta.revision, version: meta.version, chunks: meta.chunks, updatedAt: meta.updated_at, bytes: Buffer.byteLength(raw) }, verification: v };
  await writeFile(resolve(runDir, local ? 'local-rehearsal.json' : 'apply.json'), json(out));
  console.log(JSON.stringify(v));
  if (!v.passed) process.exitCode = 1;
}
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
