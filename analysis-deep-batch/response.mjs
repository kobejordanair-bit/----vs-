// Pure helpers for Claude API responses: price, usage, draft text, search log. No network.
// USD per million tokens (5-minute cache writes) and per web search, from the Claude API price list.
export const PRICE = {
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  'claude-fable-5-2': { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 },
};
export const SEARCH_USD = 10 / 1000;

export function costOf(usage, model, { batch }) {
  const p = PRICE[model], f = batch ? 0.5 : 1;
  const u = k => usage?.[k] || 0;
  const tokensUSD = (u('input_tokens') * p.input + u('cache_creation_input_tokens') * p.cacheWrite + u('cache_read_input_tokens') * p.cacheRead + u('output_tokens') * p.output) / 1e6 * f;
  const searches = usage?.server_tool_use?.web_search_requests || 0;
  return { tokensUSD: +tokensUSD.toFixed(4), searches, searchUSD: +(searches * SEARCH_USD).toFixed(4), totalUSD: +(tokensUSD + searches * SEARCH_USD).toFixed(4) };
}

export const addUsage = (a, b) => {
  const out = { ...a };
  for (const k of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) out[k] = (a[k] || 0) + (b?.[k] || 0);
  out.server_tool_use = { web_search_requests: (a.server_tool_use?.web_search_requests || 0) + (b?.server_tool_use?.web_search_requests || 0) };
  return out;
};

// The draft is the text written after the last tool result (what the website would save).
export function extractDraft(content) {
  const types = content.map(b => b.type);
  let last = -1;
  types.forEach((t, i) => { if (t.endsWith('_tool_result')) last = i; });
  const text = content.slice(last + 1).filter(b => b.type === 'text').map(b => b.text).join('').trim();
  const before = content.slice(0, last + 1).filter(b => b.type === 'text').map(b => b.text).join('').trim();
  return { text, textBeforeLastSearch: before.length };
}

// Public search log: queries and result URLs/titles only (no page excerpts).
export function searchLog(content) {
  const queries = [], urls = new Map(), cited = new Set();
  const walk = x => {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) return x.forEach(walk);
    if (typeof x.url === 'string' && /^https?:/.test(x.url)) urls.set(x.url, { url: x.url, title: x.title ?? null, pageAge: x.page_age ?? null });
    for (const [k, v] of Object.entries(x)) if (k !== 'encrypted_content' && k !== 'encrypted_index') walk(v);
  };
  for (const b of content) {
    if (b.type === 'server_tool_use') queries.push({ tool: b.name, query: b.input?.query ?? null });
    if (b.type.endsWith('_tool_result')) walk(b.content);
    if (b.type === 'text') for (const c of b.citations || []) if (c.url) cited.add(c.url);
  }
  return { queries, results: [...urls.values()].map(r => ({ ...r, cited: cited.has(r.url) })) };
}
