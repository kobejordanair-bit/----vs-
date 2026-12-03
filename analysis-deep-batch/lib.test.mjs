// Live data: both the userdata document and the website's 全功能備份 must give the same people,
// and a person whose deepAnalysis is already in the cloud must never be picked as missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { liveSource, loadPeople, loadStaticLegends, replaceVerdictField, parseVerdict } from './lib.mjs';

const statics = await loadStaticLegends();
const s0 = statics[0], s1 = statics[1];
const custom = { id: 'custom_甲_1', name: '測試甲', type: 'minister', dynasty: '唐朝', rank: 'B', title: '某', tag: '某', desc: '某', poem: '某' };
const data = {
  customLegends: [custom],
  modifiedLegends: { [s0.id]: { deepAnalysis: '舊稿' }, [custom.id]: { deepAnalysis: '自訂人物也存在這裡' }, [s1.id]: { deepAnalysis: '   ' } },
};
const missingIds = async source => new Set((await loadPeople(source)).filter(p => !p.has.deepAnalysis).map(p => p.id));

test('backup and userdata document give the same missing list', async () => {
  const fromBackup = await missingIds(liveSource({ format: 'dynasty-backup', schemaVersion: 1, exportedAt: '2026-12-04T00:00:00Z', data }, 'x'));
  const fromDoc = await missingIds(liveSource({ revision: 9, ...data }, 'y'));
  assert.deepEqual([...fromBackup].sort(), [...fromDoc].sort());
  assert.ok(!fromBackup.has(s0.id), 'static person with a cloud deepAnalysis is not missing');
  assert.ok(!fromBackup.has(custom.id), 'custom person with a cloud deepAnalysis is not missing');
  assert.ok(fromBackup.has(s1.id), 'whitespace-only deepAnalysis counts as missing');
  assert.equal(fromBackup.size, statics.length - 1);
});

for (const [name, bad] of Object.entries({
  wrong_schema: { format: 'dynasty-backup', schemaVersion: 2, data },
  no_data: { format: 'dynasty-backup', schemaVersion: 1 },
  doc_without_modified: { customLegends: [] },
  recovery_bundle: { format: 'dynasty-recovery-bundle' },
})) test(`unreadable live data is refused: ${name}`, () => assert.throws(() => liveSource(bad, 'z')));

test('post-edit replaces only the field in 【建議定案】', () => {
  const text = ['### 第四步', '原簡評：舊的一句話，不能被改到。', '', '【建議定案】', '評級：A', '稱號：某公', '標籤：某', '**簡評：** 原本超過五十字的一句。', '判詞：某某某。', ''].join('\n');
  const out = replaceVerdictField(text, 'desc', '縮短後的一句。');
  assert.equal(parseVerdict(out).desc, '縮短後的一句。');
  assert.ok(out.includes('原簡評：舊的一句話，不能被改到。'), 'body line untouched');
  assert.equal(out.replace('縮短後的一句。', '原本超過五十字的一句。'), text, 'nothing else changed');
  assert.equal(parseVerdict(replaceVerdictField(text, 'poem', '新判詞。')).poem, '新判詞。');
  assert.throws(() => replaceVerdictField(text, 'rank', 'S'), /cannot be edited/);
  assert.throws(() => replaceVerdictField(text.replace('【建議定案】', '【定案】'), 'desc', 'x'), /no 【建議定案】/);
  assert.throws(() => replaceVerdictField(text.replace('**簡評：**', '說明：'), 'desc', 'x'), /found 0 times/);
  assert.throws(() => replaceVerdictField(text, 'desc', '兩行\n不行'), /one non-empty line/);
});
