// Live data: both the userdata document and the website's 全功能備份 must give the same people,
// and a person whose deepAnalysis is already in the cloud must never be picked as missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { liveSource, loadPeople, loadStaticLegends } from './lib.mjs';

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
