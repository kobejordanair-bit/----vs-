import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../src/contracts.mjs';
import { generateAI, streamAI, claudeMessages, CLAUDE_MODEL } from '../src/claude.mjs';
import { PRIMARY_MODEL, FALLBACK_MODEL } from '../src/gemini.mjs';
import { createToken } from '../src/auth.mjs';
import { createWorker } from '../src/worker.mjs';

const rejectsStatus = (promise, status) => assert.rejects(promise, error => error instanceof HttpError && error.status === status);
const env = { ANTHROPIC_API_KEY: 'claude-test-key', GOOGLE_API_KEY: 'gemini-test-key' };
const aiBody = { contents: [{ role: 'user', parts: [{ text: '測試' }] }], is_json: false };
const isClaude = url => url.startsWith('https://api.anthropic.com/');
const geminiJson = text => ({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] });
// Byte-chunked SSE (7 bytes per read) so events and UTF-8 characters split across reads.
function chunked(text) {
  const bytes = new TextEncoder().encode(text); let position = 0;
  return new Response(new ReadableStream({ pull(controller) { if (position >= bytes.length) { controller.close(); return; } controller.enqueue(bytes.slice(position, position += 7)); } }), { headers: { 'Content-Type': 'text/event-stream' } });
}
const claudeSse = events => chunked(events.map(event => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join(''));
const geminiSse = values => chunked(values.map(value => `data: ${JSON.stringify(value)}\r\n\r\n`).join(''));
function claudeEvents(texts, stop = 'end_turn') {
  return [
    { type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', model: CLAUDE_MODEL, content: [] } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '不應出現的思考' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'ping' },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    ...texts.map(text => ({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } })),
    { type: 'content_block_stop', index: 1 },
    ...(stop ? [{ type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 12 } }, { type: 'message_stop' }] : []),
  ];
}
// Answers Claude with the given response and Gemini with a normal reply, recording every call.
function providers(claude, calls = []) {
  return async (url, options) => {
    calls.push({ url, options });
    if (isClaude(url)) return typeof claude === 'function' ? claude() : claude;
    return url.includes('streamGenerateContent') ? geminiSse([geminiJson('Gemini 回答')]) : Response.json(geminiJson('Gemini 回答'));
  };
}

test('Claude request maps Gemini contents, model, effort and headers', async () => {
  const calls = [];
  const body = { contents: [
    { role: 'user', parts: [{ text: '人設' }] }, { role: 'model', parts: [{ text: '已知悉' }] },
    { role: 'model', parts: [{ text: '吾乃某人' }] }, { role: 'user', parts: [{ text: '   ' }] }, { role: 'user', parts: [{ text: '請問' }] },
  ], is_json: false };
  const result = await generateAI(env, body, providers(claudeSse(claudeEvents(['完整', '回答'])), calls));
  assert.deepEqual(result, { result: '完整回答', model: CLAUDE_MODEL });
  assert.equal(calls.length, 1); assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');
  const { headers } = calls[0].options; assert.equal(headers['x-api-key'], 'claude-test-key'); assert.equal(headers['anthropic-version'], '2026-10-21');
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    model: CLAUDE_MODEL, max_tokens: 32000, stream: true, output_config: { effort: 'low' },
    messages: [{ role: 'user', content: '人設' }, { role: 'assistant', content: '已知悉\n\n吾乃某人' }, { role: 'user', content: '請問' }],
  });
});
test('Claude deployment variables replace model and effort; unknown effort falls back to low', async () => {
  const calls = [];
  const result = await generateAI({ ...env, CLAUDE_MODEL: 'claude-sonnet-5-5', CLAUDE_EFFORT: 'medium' }, aiBody, providers(claudeSse(claudeEvents(['好'])), calls));
  assert.equal(result.model, 'claude-sonnet-5-5'); const sent = JSON.parse(calls[0].options.body); assert.equal(sent.model, 'claude-sonnet-5-5'); assert.deepEqual(sent.output_config, { effort: 'medium' });
  await generateAI({ ...env, CLAUDE_EFFORT: 'turbo' }, aiBody, providers(claudeSse(claudeEvents(['好'])), calls));
  assert.deepEqual(JSON.parse(calls[1].options.body).output_config, { effort: 'low' });
});
test('is_json adds a JSON-only system prompt and strips a stray Markdown fence', async () => {
  const calls = [];
  const result = await generateAI(env, { ...aiBody, is_json: true }, providers(claudeSse(claudeEvents(['```json\n{"ok":', 'true}\n```'])), calls));
  assert.equal(result.result, '{"ok":true}'); assert.match(JSON.parse(calls[0].options.body).system, /JSON/);
});
test('without ANTHROPIC_API_KEY the Gemini contract is unchanged', async () => {
  const calls = [];
  assert.deepEqual(await generateAI({ GOOGLE_API_KEY: 'gemini-test-key' }, aiBody, providers(null, calls)), { result: 'Gemini 回答', model: PRIMARY_MODEL });
  assert.ok(calls.every(call => !isClaude(call.url)));
  await rejectsStatus(generateAI({}, aiBody, async () => { throw new Error('must not call'); }), 503);
  await rejectsStatus(generateAI(env, { contents: [] }, async () => { throw new Error('must not call'); }), 400);
});
test('conversations Claude cannot accept (leading or trailing AI turn) go straight to Gemini', async () => {
  assert.equal(claudeMessages([{ role: 'model', parts: [{ text: '開場' }] }, { role: 'user', parts: [{ text: '問' }] }]), null);
  assert.equal(claudeMessages([{ role: 'user', parts: [{ text: '問' }] }, { role: 'model', parts: [{ text: '預填' }] }]), null);
  const calls = [];
  const result = await generateAI(env, { contents: [{ role: 'user', parts: [{ text: '問' }] }, { role: 'model', parts: [{ text: '預填' }] }] }, providers(null, calls));
  assert.equal(result.model, PRIMARY_MODEL); assert.equal(result.fallback, undefined); assert.ok(calls.every(call => !isClaude(call.url)));
});
for (const status of [400, 401, 402, 429, 500, 529]) test(`Claude HTTP ${status} falls back to Gemini without leaking the provider body`, async () => {
  const calls = [];
  const result = await generateAI(env, aiBody, providers(() => new Response('claude-test-key verbose upstream detail', { status }), calls));
  assert.deepEqual(result, { result: 'Gemini 回答', model: PRIMARY_MODEL, fallback: true });
  assert.ok(isClaude(calls[0].url)); assert.ok(!isClaude(calls[1].url));
});
test('Claude network failure and overload before message_start fall back for JSON and SSE', async () => {
  assert.equal((await generateAI(env, aiBody, providers(() => { throw new TypeError('network'); }))).fallback, true);
  const overloaded = () => claudeSse([{ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]);
  assert.equal((await generateAI(env, aiBody, providers(overloaded))).fallback, true);
  const response = await streamAI(env, aiBody, providers(overloaded));
  const text = await response.text(); assert.ok(text.startsWith(`data: {"model":"${PRIMARY_MODEL}","fallback":true}`)); assert.ok(text.includes('"text":"Gemini 回答"')); assert.ok(text.endsWith('data: [DONE]\n\n'));
});
test('Gemini fallback keeps its own Pro to Flash retry', async () => {
  let gemini = 0;
  const result = await generateAI(env, aiBody, async url => isClaude(url) ? new Response('', { status: 529 }) : ++gemini === 1 ? new Response('', { status: 503 }) : Response.json(geminiJson('Flash 回答')));
  assert.deepEqual(result, { result: 'Flash 回答', model: FALLBACK_MODEL, fallback: true });
});
test('Claude failures surface as ordinary errors when Gemini is not configured', async () => {
  await rejectsStatus(generateAI({ ANTHROPIC_API_KEY: 'k' }, aiBody, async () => new Response('', { status: 529 })), 429);
  await rejectsStatus(generateAI({ ANTHROPIC_API_KEY: 'k' }, aiBody, async () => new Response('', { status: 401 })), 502);
  await rejectsStatus(streamAI({ ANTHROPIC_API_KEY: 'k' }, aiBody, async () => new Response('', { status: 429 })), 429);
});
test('Claude SSE re-emits model, text and DONE, splitting UTF-8 safely and hiding thinking', async () => {
  const response = await streamAI(env, aiBody, providers(claudeSse(claudeEvents(['漢😀', '第二段']))));
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const text = await response.text();
  assert.ok(text.startsWith(`data: {"model":"${CLAUDE_MODEL}"}\n\n`)); assert.ok(text.includes('"text":"漢😀"')); assert.ok(text.includes('"text":"第二段"'));
  assert.ok(!text.includes('不應出現的思考')); assert.ok(!text.includes('fallback')); assert.ok(text.endsWith('data: [DONE]\n\n'));
});
test('max_tokens, refusal and a cut-off stream never announce DONE nor fall back', async () => {
  for (const [stop, status] of [['max_tokens', 502], ['refusal', 422], [null, 502], ['model_context_window_exceeded', 502]]) {
    const calls = [];
    const response = await streamAI(env, aiBody, providers(claudeSse(claudeEvents(['應保留的部分回覆'], stop)), calls));
    const text = await response.text(); assert.ok(text.includes('應保留的部分回覆')); assert.ok(text.includes('"error":')); assert.ok(!text.includes('[DONE]'));
    await rejectsStatus(generateAI(env, aiBody, providers(claudeSse(claudeEvents(['部分'], stop)), calls)), status);
    assert.ok(calls.every(call => isClaude(call.url)));
  }
});
test('a midstream error after text reports an error on SSE, while JSON falls back to Gemini', async () => {
  const broken = () => claudeSse([...claudeEvents(['部分回答'], null), { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]);
  const text = await (await streamAI(env, aiBody, providers(broken))).text();
  assert.ok(text.includes('"text":"部分回答"')); assert.ok(text.includes('"error":"AI 服務繁忙，請稍後重試"')); assert.ok(!text.includes('[DONE]'));
  assert.deepEqual(await generateAI(env, aiBody, providers(broken)), { result: 'Gemini 回答', model: PRIMARY_MODEL, fallback: true });
});
test('Worker /api/gemini routes answer with Claude when the key is configured', async () => {
  const secret = 'claude-route-secret', now = Date.parse('2026-12-04T08:00:00Z');
  const store = { rateLimit: async () => true };
  const worker = createWorker({ store, now: () => now, fetcher: async url => {
    assert.ok(isClaude(url)); return claudeSse(claudeEvents(['路由回答']));
  } });
  const headers = { 'x-app-token': await createToken(secret, now), 'Content-Type': 'application/json' };
  const routeEnv = { ...env, APP_SECRET: secret };
  const ai = await worker.fetch(new Request('https://dynasty.piamamba.com/api/gemini', { method: 'POST', headers, body: JSON.stringify(aiBody) }), routeEnv, {});
  assert.deepEqual(await ai.json(), { result: '路由回答', model: CLAUDE_MODEL });
  const stream = await worker.fetch(new Request('https://dynasty.piamamba.com/api/gemini/stream', { method: 'POST', headers, body: JSON.stringify(aiBody) }), routeEnv, {});
  const text = await stream.text(); assert.ok(text.includes('"text":"路由回答"')); assert.ok(text.endsWith('data: [DONE]\n\n'));
});
