// Claude provider for the existing /api/gemini contract. The request body stays
// Gemini-shaped ({ contents, is_json }) and the response keeps the same
// { result, model } JSON and { model } / { text } / [DONE] SSE framing, so the
// frontend does not change. When ANTHROPIC_API_KEY is absent, or Claude cannot
// answer, the request goes to the existing Gemini chain.
import { HttpError } from './contracts.mjs';
import { chatContents, upstreamEvents, generateGemini, streamGemini } from './gemini.mjs';
export const CLAUDE_MODEL = 'claude-opus-5-5';
// Opus 5.5 always thinks; effort is the only control. Low keeps replies quick.
export const CLAUDE_EFFORT = 'low';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const API_URL = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2026-10-21';
// Thinking counts toward max_tokens, so leave room beyond the visible reply.
const MAX_TOKENS = 32000;
const JSON_SYSTEM = '只輸出一個合法的 JSON 值：不要加 Markdown 程式碼圍欄、說明文字或任何前後綴。';
// Upstream failures where Gemini can still answer (HTTP errors, overload, broken streams).
class ClaudeUnavailable extends HttpError {
  constructor(status) {
    const busy = status === 429 || status === 529;
    super(busy ? 429 : 502, busy ? 'AI 服務繁忙，請稍後重試' : 'AI 服務暫時無法使用，請稍後重試');
    this.providerStatus = status;
  }
}
// Gemini contents -> Claude messages. Claude needs alternating roles that start
// and end with the user, so same-role turns are joined; null means "use Gemini".
export function claudeMessages(contents) {
  const messages = [];
  for (const { role, parts } of contents) {
    const text = parts[0].text;
    if (!text.trim()) continue;
    const claudeRole = role === 'user' ? 'user' : 'assistant', last = messages.at(-1);
    if (last?.role === claudeRole) last.content += `\n\n${text}`;
    else messages.push({ role: claudeRole, content: text });
  }
  return messages[0]?.role === 'user' && messages.at(-1).role === 'user' ? messages : null;
}
function claudeModel(env) { return env.CLAUDE_MODEL || CLAUDE_MODEL; }
function requestBody(env, messages, json) {
  const effort = EFFORTS.includes(env.CLAUDE_EFFORT) ? env.CLAUDE_EFFORT : CLAUDE_EFFORT;
  return { model: claudeModel(env), max_tokens: MAX_TOKENS, stream: true, output_config: { effort }, ...(json ? { system: JSON_SYSTEM } : {}), messages };
}
async function nextEvent(events) {
  try { return await events.next(); } catch { throw new ClaudeUnavailable(502); }
}
// Opens the upstream stream and reads up to message_start, so an overload that
// arrives as the first SSE event can still fall back before anything is sent.
async function openClaude(env, messages, json, fetcher, signal) {
  let response;
  try {
    response = await fetcher(API_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': API_VERSION },
      body: JSON.stringify(requestBody(env, messages, json)), signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ClaudeUnavailable(502);
  }
  if (!response.ok) { await response.body?.cancel(); throw new ClaudeUnavailable(response.status); }
  const events = upstreamEvents(response)[Symbol.asyncIterator]();
  for (;;) {
    let next;
    try { next = await nextEvent(events); } catch (error) { await events.return?.(); throw error; }
    const event = next.value;
    if (next.done || event?.type === 'error') {
      await events.return?.();
      throw new ClaudeUnavailable(event?.error?.type === 'overloaded_error' ? 529 : 502);
    }
    if (event?.type === 'message_start') return { events, model: claudeModel(env) };
  }
}
function requireComplete(reason) {
  if (reason === 'end_turn' || reason === 'stop_sequence') return;
  if (reason === 'refusal') throw new HttpError(422, 'AI 無法完成這段內容，請調整提問後重試');
  throw new HttpError(502, reason === 'max_tokens' ? 'AI 回覆達到長度上限，內容尚未完成；請保留已產生文字並縮短要求後重試' : 'AI 回覆尚未完整結束，請保留已產生內容後重試');
}
// Yields visible reply text only (thinking blocks are skipped) and throws when
// the reply ends without a normal stop reason.
async function* claudeText(events) {
  let stop;
  try {
    for (;;) {
      const next = await nextEvent(events);
      if (next.done) break;
      const event = next.value;
      if (event?.type === 'error') throw new ClaudeUnavailable(event.error?.type === 'overloaded_error' ? 529 : 502);
      if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) yield event.delta.text;
      else if (event?.type === 'message_delta' && event.delta?.stop_reason) stop = event.delta.stop_reason;
      else if (event?.type === 'message_stop') break;
    }
    requireComplete(stop);
  } finally { await events.return?.(); }
}
// JSON callers parse the whole reply; drop a Markdown fence if one slips through.
function stripJsonFence(text) {
  const fenced = text.trim().match(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/i);
  return fenced ? fenced[1].trim() : text.trim();
}
function canFallback(error, env, signal) {
  return !signal?.aborted && error instanceof ClaudeUnavailable && Boolean(env.GOOGLE_API_KEY);
}
function claudeRequest(env, body) {
  const contents = chatContents(body);
  return env.ANTHROPIC_API_KEY ? claudeMessages(contents) : null;
}
export async function generateAI(env, body, fetcher = fetch, signal) {
  const messages = claudeRequest(env, body);
  if (!messages) return generateGemini(env, body, fetcher, signal);
  const json = Boolean(body.is_json);
  try {
    const opened = await openClaude(env, messages, json, fetcher, signal);
    let result = '';
    for await (const text of claudeText(opened.events)) result += text;
    if (!result.trim()) throw new HttpError(502, 'AI 沒有產生可顯示的內容，請稍後重試');
    return { result: json ? stripJsonFence(result) : result, model: opened.model };
  } catch (error) {
    if (!canFallback(error, env, signal)) throw error;
    console.warn(`Claude unavailable (${error.providerStatus}); answering with Gemini`);
    return { ...await generateGemini(env, body, fetcher, signal), fallback: true };
  }
}
export async function streamAI(env, body, fetcher = fetch, signal) {
  const messages = claudeRequest(env, body);
  if (!messages) return streamGemini(env, body, fetcher, signal);
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  let opened;
  try { opened = await openClaude(env, messages, Boolean(body.is_json), fetcher, controller.signal); }
  catch (error) {
    signal?.removeEventListener('abort', abort);
    if (!canFallback(error, env, signal)) throw error;
    console.warn(`Claude unavailable (${error.providerStatus}); streaming with Gemini`);
    return streamGemini(env, body, fetcher, signal, { fallback: true });
  }
  const encoder = new TextEncoder(), texts = claudeText(opened.events);
  let initial = true, produced = false, finished = false;
  const release = async () => { controller.abort(); await texts.return?.(); signal?.removeEventListener('abort', abort); };
  const source = new ReadableStream({
    async pull(stream) {
      if (finished) return;
      const send = value => stream.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
      if (initial) { initial = false; send({ model: opened.model }); return; }
      try {
        const next = await texts.next();
        if (!next.done) { produced = true; send({ text: next.value }); return; }
        if (!produced) throw new HttpError(502, 'AI 沒有產生可顯示的內容，請稍後重試');
        finished = true; stream.enqueue(encoder.encode('data: [DONE]\n\n')); stream.close(); signal?.removeEventListener('abort', abort);
      } catch (error) {
        finished = true;
        send({ error: error instanceof HttpError ? error.detail : 'AI 串流中斷，請保留已產生內容後重試' });
        stream.close(); await release();
      }
    },
    async cancel() { finished = true; await release(); },
  });
  return new Response(source, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-store', 'X-Accel-Buffering': 'no' } });
}
