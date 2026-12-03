// Tests for response.mjs with hand-made response shapes (no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import { costOf, addUsage, extractDraft, searchLog } from './response.mjs';

const content = [
  { type: 'thinking', thinking: '', signature: 'x' },
  { type: 'text', text: '我先查一下。' },
  { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: '隋文帝 開皇律' } },
  { type: 'web_search_tool_result', tool_use_id: 's1', content: [
    { type: 'web_search_result', url: 'https://example.edu/a', title: 'A', page_age: '2020', encrypted_content: 'zzz' },
    { type: 'web_search_result', url: 'https://example.org/b', title: 'B', encrypted_content: 'zzz' },
  ] },
  { type: 'text', text: '### 第一步【榜單錨定】\n隋文帝', citations: null },
  { type: 'text', text: '統一南北', citations: [{ type: 'web_search_result_location', url: 'https://example.edu/a', title: 'A', cited_text: '...' }] },
  { type: 'text', text: '。\n【建議定案】\n評級：S\n' },
];

test('draft is the text after the last tool result, joined across citation splits', () => {
  const d = extractDraft(content);
  assert.equal(d.text, '### 第一步【榜單錨定】\n隋文帝統一南北。\n【建議定案】\n評級：S');
  assert.equal(d.textBeforeLastSearch, '我先查一下。'.length);
});

test('no tool use: the whole text is the draft', () => {
  assert.equal(extractDraft([{ type: 'text', text: ' 全文 ' }]).text, '全文');
});

test('search log keeps queries and URLs, marks cited ones, drops page content', () => {
  const log = searchLog(content);
  assert.deepEqual(log.queries, [{ tool: 'web_search', query: '隋文帝 開皇律' }]);
  assert.deepEqual(log.results.map(r => [r.url, r.cited]), [['https://example.edu/a', true], ['https://example.org/b', false]]);
  assert.ok(!JSON.stringify(log).includes('zzz'));
});

test('cost: standard and batch (half tokens, searches full price)', () => {
  const usage = { input_tokens: 1_000_000, output_tokens: 100_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 1_000_000, server_tool_use: { web_search_requests: 10 } };
  assert.deepEqual(costOf(usage, 'claude-opus-5-5', { batch: false }), { tokensUSD: 6.2, searches: 10, searchUSD: 0.1, totalUSD: 6.3 });
  assert.deepEqual(costOf(usage, 'claude-opus-5-5', { batch: true }), { tokensUSD: 3.1, searches: 10, searchUSD: 0.1, totalUSD: 3.2 });
  // Known-bad: an unknown model must not silently cost zero.
  assert.throws(() => costOf(usage, 'claude-unknown', { batch: false }));
});

test('usage of resumed rounds adds up', () => {
  const a = { input_tokens: 1, output_tokens: 2, server_tool_use: { web_search_requests: 1 } };
  const s = addUsage(addUsage({}, a), a);
  assert.equal(s.input_tokens, 2);
  assert.equal(s.output_tokens, 4);
  assert.equal(s.server_tool_use.web_search_requests, 2);
});
