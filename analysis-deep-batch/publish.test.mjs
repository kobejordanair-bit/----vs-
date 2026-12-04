// publish.mjs: only adds missing deepAnalysis, never overwrites, chunks round-trip, SQL order is safe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { planDocument, unaffectedEqual, splitChunks, buildSql, assemble, CHUNK_BYTES, planRanks, onlyRanksChanged, siteSuggestedRank, shownRank } from './publish.mjs';

const before = {
  chatHistories: { a: [1] }, customLegends: [{ id: 'custom_1' }],
  modifiedLegends: { s1: { rank: 'A', deepAnalysis: '已有的評級' }, s2: { rank: 'B' }, s3: { deepAnalysis: '  ' } },
  revision: 105,
};
const lib = new Set(['s1', 's2', 's3', 's4', 'custom_1']);

test('adds only the missing field and bumps the revision', () => {
  const after = planDocument(before, [{ id: 's2', text: '甲' }, { id: 's3', text: '乙' }, { id: 's4', text: '丙' }, { id: 'custom_1', text: '丁' }], lib);
  assert.equal(after.revision, 106);
  assert.deepEqual(after.modifiedLegends.s2, { rank: 'B', deepAnalysis: '甲' });
  assert.equal(after.modifiedLegends.s3.deepAnalysis, '乙', 'whitespace-only counts as missing');
  assert.deepEqual(after.modifiedLegends.s4, { deepAnalysis: '丙' });
  assert.deepEqual(after.modifiedLegends.s1, before.modifiedLegends.s1);
  assert.equal(before.revision, 105, 'input not mutated');
  assert.ok(unaffectedEqual(before, after, ['s2', 's3', 's4', 'custom_1']));
});

test('bad samples are refused', () => {
  assert.throws(() => planDocument(before, [{ id: 's1', text: '新' }], lib), /already has a deepAnalysis/);
  assert.throws(() => planDocument(before, [{ id: 'nobody', text: '新' }], lib), /not in the library/);
  assert.throws(() => planDocument(before, [{ id: 's2', text: '甲' }, { id: 's2', text: '乙' }], lib), /duplicate/);
  assert.throws(() => planDocument(before, [{ id: 's2', text: ' ' }], lib), /empty draft/);
});

test('an extra change anywhere else is caught', () => {
  const after = planDocument(before, [{ id: 's2', text: '甲' }], lib);
  const touched = structuredClone(after); touched.modifiedLegends.s1.rank = 'S';
  assert.equal(unaffectedEqual(before, touched, ['s2']), false);
  const extra = structuredClone(after); extra.chatHistories.b = [];
  assert.equal(unaffectedEqual(before, extra, ['s2']), false);
  const rank = structuredClone(after); rank.modifiedLegends.s2.rank = 'A';
  assert.equal(unaffectedEqual(before, rank, ['s2']), false);
});

test('chunks round-trip under the byte cap, astral characters kept whole', () => {
  const src = JSON.stringify({ t: '𠀀漢字\'"'.repeat(20000) });
  const chunks = splitChunks(src);
  assert.equal(chunks.join(''), src);
  assert.ok(chunks.length > 1 && chunks.every(c => Buffer.byteLength(c) <= CHUNK_BYTES));
  assert.ok(chunks.every(c => !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(c)));
});

test('SQL: guard, new chunks, compare-and-swap switch, second guard, then delete', () => {
  const sql = buildSql({ oldVersion: 'old', oldRevision: 105, oldChunks: 11, newVersion: 'new', newRevision: 106, chunks: ["a'b", 'c'], timestamp: 't' });
  const at = s => sql.indexOf(s);
  assert.ok(at('SELECT 1, CASE') < at("VALUES ('userdata', 'new', 0, 'a''b')"));
  assert.ok(at("VALUES ('userdata', 'new', 1, 'c')") < at('UPDATE workspace_documents'));
  assert.ok(at('UPDATE workspace_documents') < at('SELECT 2, CASE') && at('SELECT 2, CASE') < at('DELETE FROM workspace_chunks'));
  assert.match(sql, /WHERE id = 'userdata' AND version = 'old';/);
  assert.match(sql, /version = 'old' AND revision = 105 AND chunks = 11\) = 1/);
});

// Rank changes: same writes as the site's 套用 with only 評級 ticked.
const rb = {
  chatHistories: { a: [1] },
  customLegends: [{ id: 'c1', name: '甲', rank: 'B', title: '舊稱號' }, { id: 'c2', name: '乙', rank: 'C' }],
  modifiedLegends: { s1: { deepAnalysis: '文' }, s2: { rank: 'A', deepAnalysis: '文' }, c2: { rank: 'C+' }, c1: { deepAnalysis: '文' } },
  revision: 106,
};
const staticRank = new Map([['s1', 'B+'], ['s2', 'A-'], ['s3', 'C']]);
const good = [{ id: 'c1', from: 'B', to: 'B+' }, { id: 's1', from: 'B+', to: 'A-' }, { id: 's2', from: 'A', to: 'A+' }, { id: 's3', from: 'C', to: 'D' }];

test('ranks: custom legend entry or modifiedLegends, like 套用; nothing else', () => {
  const after = planRanks(rb, good, staticRank);
  assert.equal(after.revision, 107);
  assert.deepEqual(after.customLegends[0], { id: 'c1', name: '甲', rank: 'B+', title: '舊稱號' });
  assert.deepEqual(after.modifiedLegends.c1, { deepAnalysis: '文' }, 'custom legend rank not copied into modifiedLegends');
  assert.deepEqual(after.modifiedLegends.s1, { deepAnalysis: '文', rank: 'A-' });
  assert.deepEqual(after.modifiedLegends.s2, { rank: 'A+', deepAnalysis: '文' });
  assert.deepEqual(after.modifiedLegends.s3, { rank: 'D' });
  assert.equal(rb.customLegends[0].rank, 'B', 'input not mutated');
  assert.equal(rb.modifiedLegends.s2.rank, 'A', 'input not mutated');
  for (const c of good) assert.equal(shownRank(after, staticRank, c.id), c.to);
  assert.ok(onlyRanksChanged(rb, after, good.map(c => c.id)));
});

test('ranks: bad samples are refused', () => {
  const one = c => () => planRanks(rb, [c], staticRank);
  assert.throws(one({ id: 's2', from: 'A-', to: 'A+' }), /site shows A, the draft assumed A-/, 'stale from');
  assert.throws(one({ id: 's1', from: 'B+', to: 'A++' }), /not a rank/);
  assert.throws(one({ id: 's1', from: 'B+', to: 'B+' }), /no change/);
  assert.throws(one({ id: 'nobody', from: 'B', to: 'A' }), /not in the library/);
  assert.throws(one({ id: 'c2', from: 'C+', to: 'B' }), /custom legend with a modified rank/);
  assert.throws(() => planRanks(rb, [good[0], good[0]], staticRank), /duplicate/);
});

test('ranks: an extra change anywhere else is caught', () => {
  const after = planRanks(rb, good, staticRank);
  const ids = good.map(c => c.id);
  const mutations = [
    d => { d.modifiedLegends.c2.rank = 'B'; },          // someone else's rank
    d => { d.customLegends[1].rank = 'B'; },             // someone else's custom rank
    d => { d.customLegends[0].title = '新稱號'; },       // a target's other field
    d => { d.modifiedLegends.s1.title = '新稱號'; },
    d => { d.modifiedLegends.s2.deepAnalysis = '改'; },
    d => { d.modifiedLegends.c1.rank = 'B+'; },          // custom target written to the wrong record
    d => { d.chatHistories.b = []; },
    d => { d.customLegends.reverse(); },
  ];
  for (const [i, m] of mutations.entries()) {
    const bad = structuredClone(after); m(bad);
    assert.equal(onlyRanksChanged(rb, bad, ids), false, `mutation ${i}`);
  }
});

test('siteSuggestedRank reads the verdict the way the page does', () => {
  assert.equal(siteSuggestedRank('前文評級：S\n\n【建議定案】\n**評級：** A+\n稱號：某'), 'A+');
  assert.equal(siteSuggestedRank('【建議定案】評級：B- 稱號：甲 標籤：乙'), 'B-');
  assert.equal(siteSuggestedRank('沒有定案'), null);
});

test('assemble refuses missing or out-of-order chunks', () => {
  const meta = [{ results: [{ id: 'userdata', revision: 1, version: 'v', chunks: 2 }] }];
  assert.deepEqual(assemble(meta, [{ results: [{ chunk_index: 0, content: '{"a":' }, { chunk_index: 1, content: '1}' }] }]).doc, { a: 1 });
  assert.throws(() => assemble(meta, [{ results: [{ chunk_index: 0, content: '{"a":1}' }] }]), /chunks/);
  assert.throws(() => assemble(meta, [{ results: [{ chunk_index: 1, content: '1}' }, { chunk_index: 0, content: '{"a":' }] }]), /chunks/);
});
