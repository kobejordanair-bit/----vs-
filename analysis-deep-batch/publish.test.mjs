// publish.mjs: only adds missing deepAnalysis, never overwrites, chunks round-trip, SQL order is safe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { planDocument, unaffectedEqual, splitChunks, buildSql, assemble, CHUNK_BYTES } from './publish.mjs';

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

test('assemble refuses missing or out-of-order chunks', () => {
  const meta = [{ results: [{ id: 'userdata', revision: 1, version: 'v', chunks: 2 }] }];
  assert.deepEqual(assemble(meta, [{ results: [{ chunk_index: 0, content: '{"a":' }, { chunk_index: 1, content: '1}' }] }]).doc, { a: 1 });
  assert.throws(() => assemble(meta, [{ results: [{ chunk_index: 0, content: '{"a":1}' }] }]), /chunks/);
  assert.throws(() => assemble(meta, [{ results: [{ chunk_index: 1, content: '1}' }, { chunk_index: 0, content: '{"a":' }] }]), /chunks/);
});
