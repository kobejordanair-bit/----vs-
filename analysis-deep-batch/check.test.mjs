// Known-good and known-bad samples for check.mjs. Every bad sample must fail with its own code.
// Run: npm.cmd test   (inside analysis-deep-batch)   or   node --test analysis-deep-batch/check.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { repo, loadSource, loadPeople } from './lib.mjs';
import { checkDraft, normalize, loadArchive, findQuote } from './check.mjs';

// A published 校準評級 (漢宣帝, written through the website) is the known-good base.
const good = (await readFile(resolve(repo, 'analysis-batch-50/existing/08.deepAnalysis.md'), 'utf8')).replace(/\r\n/g, '\n');
const people = await loadPeople(await loadSource({}));
const ref = new Map(people.map(p => [p.name, p.refRank]));
const person = people.find(p => p.name === '漢宣帝');
// Small stand-in for the archive so most tests stay fast; one test below uses the real archive.
const doc = (book, title, text) => ({ book, title, revisionUrl: null, base: normalize(text.replace(/〔[^〕]*〕/g, '')), full: normalize(text) });
const archiveDocs = [doc('hanshu', '漢書/卷009', '宣帝作色曰：「漢家自有制度，本以霸王道雜之，奈何純任德教，用周政乎！」〔師古曰：雜，參也。〕')];
const run = (text, extra = {}) => checkDraft(text, { person, ref, archiveDocs, ...extra });
const codes = r => r.errors.map(e => e.code);
const warnCodes = r => r.warnings.map(w => w.code);

test('published sample passes', async () => {
  const r = await run(good);
  assert.deepEqual(r.errors, []);
  assert.equal(r.facts.verdict.rank, 'A+');
  assert.ok(r.facts.rankMentions >= 5);
});

const bad = {
  missing_verdict_section: t => t.replace('【建議定案】', '【定案】'),
  verdict_rank_invalid: t => t.replace('評級：A+', '評級：A++'),
  desc_over_50: t => t.replace(/簡評：.*/, '簡評：' + '締造西漢極盛兵不血刃收回皇權'.repeat(4)),
  poem_over_20: t => t.replace(/判詞：.*/, '判詞：故劍情深知民苦，霸王道雜鑄極盛，西域都護定乾坤。'),
  verdict_field_missing: t => t.replace(/標籤：.*/, '標籤：'),
  missing_step: t => t.replace('第三步', '第參步'),
  steps_out_of_order: t => t.replace('第一步', '@@').replace('第二步', '第一步').replace('@@', '第二步'),
  verdict_not_last: t => { const at = t.indexOf('【建議定案】'); return t.slice(at) + '\n\n' + t.slice(0, at); },
  rank_mismatch: t => t.replace('對標漢文帝 (A+)', '對標漢文帝 (B-)'),
  url_in_text: t => t.replace('西域都護府', '西域都護府（https://zh.wikipedia.org/wiki/西域都護府）'),
  citation_marker: t => t.replace('西域都護府', '西域都護府[1]'),
  simplified_chinese: t => t.replace('### 第二步', '这个时期国家经济发展对后来历史产生了重要影响。\n### 第二步'),
  too_short: t => t.slice(0, 300) + '\n第二步 第三步 第四步\n' + t.slice(t.indexOf('【建議定案】')),
};
for (const [code, mutate] of Object.entries(bad)) {
  test(`bad sample fails: ${code}`, async () => {
    const text = mutate(good);
    assert.notEqual(text, good, 'mutation did not change the text');
    const r = await run(text);
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes(code), `expected ${code}, got ${JSON.stringify(codes(r))}`);
  });
}

for (const stop of ['max_tokens', 'refusal', 'pause_turn']) {
  test(`stop reason ${stop} fails`, async () => {
    const r = await run(good, { stopReason: stop });
    assert.ok(codes(r).includes('stop_reason'));
  });
}

test('rank change is a warning, not an error', async () => {
  const r = await run(good.replace('評級：A+', '評級：S-'));
  assert.deepEqual(r.errors, []);
  assert.ok(warnCodes(r).includes('rank_change'));
  assert.equal(r.facts.rankChange, 'A+ → S-');
});

test('quotations: real one verified, invented one flagged, terms ignored', async () => {
  const text = good.replace('### 第三步', '宣帝嘗曰：「漢家自有制度，本以霸王道雜之」。又自稱「朕以天下為公，不私一姓之福」。時人稱為「孝宣中興之治」。\n### 第三步');
  const r = await run(text);
  const by = Object.fromEntries(r.facts.quotes.map(q => [q.quote, q]));
  assert.equal(by['漢家自有制度，本以霸王道雜之'].status, 'archive');
  assert.equal(by['漢家自有制度，本以霸王道雜之'].book, 'hanshu');
  assert.equal(by['朕以天下為公，不私一姓之福'].status, 'unverified');
  assert.equal(by['孝宣中興之治'].status, 'term');
  assert.ok(r.warnings.some(w => w.code === 'quote_unverified' && w.detail === '朕以天下為公，不私一姓之福'));
});

test('tier headings are not people, but a wrong rank right after one still fails', async () => {
  const ok = await run(good.replace('### 第三步', '向上（S-）為何搆不著，向下(A)為何不至滑落。\n### 第三步'));
  assert.ok(!ok.warnings.some(w => w.code === 'rank_mention_not_in_table'), JSON.stringify(ok.warnings));
  const self = await run(good.replace('### 第三步', '從漢文帝（A+）到他（A+）。\n### 第三步'));
  assert.ok(!self.warnings.some(w => w.code === 'rank_mention_not_in_table'), JSON.stringify(self.warnings));
  const bad = await run(good.replace('### 第三步', '向上對標漢文帝（S）。\n### 第三步'));
  assert.ok(codes(bad).includes('rank_mismatch'));
});

test('a forward reference to a later step is not an order error', async () => {
  const r = await run(good.replace('### 第二步', '于謙留到第三步作上限參照，詳見第四步。\n\n### 第二步'));
  assert.ok(!codes(r).includes('steps_out_of_order'), JSON.stringify(r.errors));
});

test('short names and table aliases: right rank passes, wrong rank fails', async () => {
  const full = [...ref.keys()].find(n => /^宋徽宗[（(]/.test(n));
  assert.ok(full, 'table has 宋徽宗 with an alias');
  const rk = ref.get(full), wrong = rk === 'D' ? 'C' : 'D';
  const ok = await run(good.replace('### 第三步', `對照宋徽宗(${rk})、趙佶（${rk}）與完顔吳乞買（${ref.get([...ref.keys()].find(n => n.includes('吳乞買')))}）。\n### 第三步`));
  assert.deepEqual(ok.errors, []);
  assert.ok(!ok.warnings.some(w => w.code === 'rank_mention_not_in_table'), JSON.stringify(ok.warnings));
  const bad = await run(good.replace('### 第三步', `對照宋徽宗(${wrong})。\n### 第三步`));
  assert.ok(codes(bad).includes('rank_mismatch'));
  const unknown = await run(good.replace('### 第三步', '前秦苻堅(B+)可作旁證。\n### 第三步'));
  assert.ok(unknown.warnings.some(w => w.code === 'rank_mention_not_in_table'));
});

test('a short label after a book title is not checked as a quotation', async () => {
  const r = await run(good.replace('### 第三步', '《光明日報》以「特約評論員」名義刊出。\n### 第三步'));
  assert.ok(!r.facts.quotes.some(q => q.quote === '特約評論員'));
});

test('quotations of the prompt itself are not source quotes', async () => {
  const text = good.replace('### 第三步', '本評奉行「實體建制為主，文明底線為輔」。\n### 第三步');
  const r = await run(text, { prompt: '評估時奉行「實體建制為主，文明底線為輔」的大歷史觀。' });
  assert.equal(r.facts.quotes.find(q => q.quote === '實體建制為主，文明底線為輔').status, 'prompt');
});

test('variant characters and punctuation do not block a real match', async () => {
  assert.ok(findQuote(archiveDocs, '漢家自有制度本以霸王道雜之'));
  assert.ok(findQuote([doc('x', 'y', '天下爲公')], '天下為公'));
  assert.equal(findQuote(archiveDocs, '漢家自有法度，本以霸王道雜之'), null);
});

test('real archive: known quotation found, invented one not', { timeout: 120000 }, async () => {
  const docs = await loadArchive();
  assert.ok(docs.length > 4000);
  const hit = findQuote(docs, '漢家自有制度，本以霸王道雜之');
  assert.equal(hit?.book, 'hanshu');
  assert.equal(findQuote(docs, '朕以天下為公，不私一姓之福，寧負天下人'), null);
});
