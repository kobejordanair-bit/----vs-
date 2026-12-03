// Drafts 校準評級 (deepAnalysis) through the Claude API. Nothing here writes to the website.
//
// Usage (repo root; costs money only where marked $):
//   node analysis-deep-batch/run.mjs render  --label L --people 隋文帝,韓熙載 [--live private/userdata.json]
//   node analysis-deep-batch/run.mjs trial   --label L --people ...  --yes        $ standard API, one by one
//   node analysis-deep-batch/run.mjs batch   --label L --all-missing --live F --yes  $ Message Batches API (50% off)
//   node analysis-deep-batch/run.mjs status  --label L                          (batch progress)
//   node analysis-deep-batch/run.mjs collect --label L                          (batch results -> drafts)
//   node analysis-deep-batch/run.mjs check   --label L                          (re-run checks, write REVIEW.md)
//   node analysis-deep-batch/run.mjs fix     --label L                          (apply runs/L/fixes.json, recorded)
// Options: --effort high|xhigh|medium   --max-searches 5   --no-search   --model claude-opus-5-5
//
// The API key is read from analysis-deep-batch/.env (ANTHROPIC_API_KEY=...), never from the
// environment, and is never printed. Raw requests/responses go to the git-ignored private/.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { here, sha256, loadTemplate, rankingRef, renderPrompt, loadSource, loadPeople, replaceVerdictField, parseVerdict } from './lib.mjs';
import { checkDraft, loadArchive } from './check.mjs';
import { PRICE, SEARCH_USD, costOf, addUsage, extractDraft, searchLog } from './response.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = name => { const i = argv.indexOf(`--${name}`); return i < 0 ? undefined : argv[i + 1]; };
const flag = name => argv.includes(`--${name}`);
const label = opt('label');
if (!cmd || !label || !/^[a-z0-9-]{1,40}$/.test(label)) {
  console.error('usage: run.mjs <render|trial|batch|status|collect|check> --label <a-z0-9-> ...');
  process.exit(2);
}
const runDir = resolve(here, 'runs', label);
const draftDir = resolve(here, 'drafts', label);
const privDir = resolve(here, 'private', label);
const manifestPath = resolve(runDir, 'manifest.json');
const json = v => JSON.stringify(v, null, 1) + '\n';
const readJson = async p => JSON.parse(await readFile(p, 'utf8'));
const fileOf = id => `${id}.deepAnalysis.md`;
// v1: trial-1; v2: probe-1, half-1; v3 (stricter 簡評 length): later runs. Resuming a paused item reuses its saved request.
const SYSTEM_FILE = 'system-prompt.v3.md';
// A label is used once it was sent or has results; a render-only manifest may be rebuilt.
const usedLabel = () => { if (!existsSync(manifestPath)) return false; const m = JSON.parse(readFileSync(manifestPath, 'utf8')); return Boolean(m.batch || m.items.some(i => i.result)); };

async function apiClient() {
  const envPath = resolve(here, '.env');
  if (!existsSync(envPath)) throw Error('找不到 analysis-deep-batch/.env（請照 README 放金鑰）');
  const env = (await readFile(envPath, 'utf8')).replace(/^﻿/, '');
  // ANTHROPIC_API_KEY=sk-ant-…, or the bare key alone on its line.
  const m = env.match(/^\s*ANTHROPIC_API_KEY\s*=\s*["']?([^"'\s]+)["']?\s*$/m) || env.match(/^\s*(sk-ant-[A-Za-z0-9_-]+)\s*$/m);
  if (!m) throw Error('.env 裡沒有 ANTHROPIC_API_KEY=… 這一行');
  return new Anthropic({ apiKey: m[1], maxRetries: 4, timeout: 30 * 60 * 1000 });
}

async function setup() {
  const effort = opt('effort') || 'high';
  const model = opt('model') || 'claude-opus-5-5';
  if (!PRICE[model]) throw Error(`unknown model ${model}`);
  const maxSearches = flag('no-search') ? 0 : Number(opt('max-searches') || 5);
  const { template, sha256: templateSha256 } = await loadTemplate();
  const system = (await readFile(resolve(here, SYSTEM_FILE), 'utf8')).replace(/\r\n/g, '\n').trim();
  const source = await loadSource({ live: opt('live') });
  const people = await loadPeople(source);
  const ref = rankingRef(people);
  return { effort, model, maxSearches, template, templateSha256, system, systemSha256: sha256(system), source, people, ref };
}

// --skip-labels a,b : leave out people who already have a successful draft in those runs.
function skipIds() {
  const ids = new Set();
  for (const l of (opt('skip-labels') || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const p = resolve(here, 'runs', l, 'manifest.json');
    if (!existsSync(p)) throw Error(`--skip-labels: ${l} 沒有 manifest`);
    for (const i of JSON.parse(readFileSync(p, 'utf8')).items) if (i.result?.draftSha256 && i.result.stopReason === 'end_turn') ids.add(i.id);
  }
  return ids;
}

function pick(people, ctx) {
  if (flag('all-missing')) {
    const skip = skipIds();
    const list = people.filter(p => !p.has.deepAnalysis && !skip.has(p.id));
    // --sample N : N people spread evenly over the list (built-in and custom in proportion).
    const k = Number(opt('sample') || 0), n = list.length;
    if (!k || k >= n) return list;
    return list.filter((_, i) => Math.floor(i * k / n) !== Math.floor((i - 1) * k / n));
  }
  const want = (opt('people') || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);
  if (!want.length) throw Error('--people 或 --all-missing');
  return want.map(w => {
    const hits = people.filter(p => p.id === w || p.name === w);
    if (hits.length !== 1) throw Error(`${w}: ${hits.length} matches`);
    if (hits[0].has.deepAnalysis) throw Error(`${w} already has deepAnalysis; this tool never overwrites a published field`);
    return hits[0];
  });
}

// One request body, identical for the standard API and the Batch API.
function buildParams(ctx, person) {
  const { prefix, suffix, rendered } = renderPrompt(ctx.template, ctx.ref, person);
  const params = {
    model: ctx.model,
    max_tokens: 32000,
    thinking: { type: 'adaptive' },
    output_config: { effort: ctx.effort },
    system: [{ type: 'text', text: ctx.system }],
    messages: [{ role: 'user', content: [
      { type: 'text', text: prefix, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: suffix },
    ] }],
  };
  if (ctx.maxSearches > 0) params.tools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: ctx.maxSearches }];
  return { params, rendered };
}

async function writeRequests(ctx, chosen) {
  await mkdir(resolve(privDir, 'requests'), { recursive: true });
  await mkdir(runDir, { recursive: true });
  const items = [];
  for (const [i, p] of chosen.entries()) {
    const { params, rendered } = buildParams(ctx, p);
    const body = json(params);
    await writeFile(resolve(privDir, 'requests', `${p.id}.json`), body);
    items.push({ customId: `d${String(i).padStart(4, '0')}`, id: p.id, name: p.name, type: p.type, dynasty: p.dynasty, record: p.record, rank: p.rank, title: p.title,
      promptSha256: sha256(rendered), requestSha256: sha256(body), promptChars: [...rendered].length });
  }
  const manifest = {
    format: 'dynasty-deep-analysis-run', schemaVersion: 1, label, createdAt: new Date().toISOString(),
    field: 'deepAnalysis', model: ctx.model, effort: ctx.effort, maxSearches: ctx.maxSearches, maxTokens: 32000,
    source: { kind: ctx.source.kind, label: ctx.source.label, revision: ctx.source.revision, sha256: ctx.source.sha256 },
    originalPrompt: { file: 'backend/index.html', function: '_loadCalibrationContent', sha256: ctx.templateSha256, unchanged: true },
    systemPrompt: { file: `analysis-deep-batch/${SYSTEM_FILE}`, sha256: ctx.systemSha256 },
    rankingRefSha256: sha256(ctx.ref),
    policy: 'analysis-deep-batch/author-policy.v3.json',
    items,
  };
  await writeFile(manifestPath, json(manifest));
  return manifest;
}

async function saveResult(manifest, item, message, { batch, rounds = 1, usage }) {
  await mkdir(resolve(privDir, 'raw'), { recursive: true });
  await mkdir(draftDir, { recursive: true });
  await writeFile(resolve(privDir, 'raw', `${item.id}.json`), json(message));
  const { text, textBeforeLastSearch } = extractDraft(message.content);
  if (text) await writeFile(resolve(draftDir, fileOf(item.id)), text);
  item.result = {
    at: new Date().toISOString(), messageId: message.id, model: message.model, stopReason: message.stop_reason,
    stopDetails: message.stop_details ?? null, rounds, batch, usage, cost: costOf(usage, manifest.model, { batch }),
    draftFile: text ? `analysis-deep-batch/drafts/${label}/${fileOf(item.id)}` : null, draftSha256: text ? sha256(text) : null, draftChars: [...text].length,
    textBeforeLastSearch, search: searchLog(message.content),
  };
}

async function runTrial(ctx, manifest) {
  const client = await apiClient();
  const one = async item => {
    const params = JSON.parse(await readFile(resolve(privDir, 'requests', `${item.id}.json`), 'utf8'));
    const t0 = Date.now();
    let message, usage = {}, rounds = 0;
    const messages = [...params.messages];
    // Same body as the batch; a paused server-tool turn is resumed (the batch would need a second round).
    while (rounds < 4) {
      rounds++;
      message = await client.messages.stream({ ...params, messages }).finalMessage();
      usage = addUsage(usage, message.usage);
      if (message.stop_reason !== 'pause_turn') break;
      messages.push({ role: 'assistant', content: message.content });
    }
    if (rounds > 1) message = { ...message, content: messages.slice(1).flatMap(m => m.content).concat(message.content) };
    await saveResult(manifest, item, message, { batch: false, rounds, usage });
    item.result.seconds = Math.round((Date.now() - t0) / 1000);
    console.log(`${item.name}: ${message.stop_reason}, ${item.result.draftChars} 字, 搜尋 ${item.result.cost.searches} 次, US$${item.result.cost.totalUSD}, ${item.result.seconds}s`);
  };
  // First alone (writes the shared cache prefix), then the rest in parallel, as a batch would mix them.
  const [first, ...rest] = manifest.items;
  const settle = async item => { try { await one(item); } catch (e) { item.result = { error: String(e?.message || e).slice(0, 500) }; console.log(`${item.name}: 失敗 ${item.result.error}`); } };
  await settle(first);
  await writeFile(manifestPath, json(manifest));
  await Promise.all(rest.map(settle));
  await writeFile(manifestPath, json(manifest));
}

async function runBatch(manifest) {
  const client = await apiClient();
  const requests = [];
  for (const item of manifest.items) requests.push({ custom_id: item.customId, params: JSON.parse(await readFile(resolve(privDir, 'requests', `${item.id}.json`), 'utf8')) });
  const batch = await client.messages.batches.create({ requests });
  manifest.batch = { id: batch.id, createdAt: batch.created_at, status: batch.processing_status };
  await writeFile(manifestPath, json(manifest));
  console.log(`batch ${batch.id}: ${batch.processing_status}, ${requests.length} requests`);
}

async function batchStatus(manifest) {
  const client = await apiClient();
  const b = await client.messages.batches.retrieve(manifest.batch.id);
  manifest.batch.status = b.processing_status;
  manifest.batch.counts = b.request_counts;
  await writeFile(manifestPath, json(manifest));
  console.log(JSON.stringify({ status: b.processing_status, counts: b.request_counts }));
}

async function batchCollect(manifest) {
  const client = await apiClient();
  const byCustom = new Map(manifest.items.map(i => [i.customId, i]));
  for await (const r of await client.messages.batches.results(manifest.batch.id)) {
    const item = byCustom.get(r.custom_id);
    if (!item) continue;
    if (r.result.type === 'succeeded') await saveResult(manifest, item, r.result.message, { batch: true, usage: r.result.message.usage });
    else item.result = { batch: true, error: r.result.type, detail: r.result.error?.error?.type ?? r.result.error?.type ?? null };
  }
  await writeFile(manifestPath, json(manifest));
}

// A batch result that stopped at pause_turn (server-side search loop hit its limit) is continued on
// the standard API, exactly like the trial loop; that part is billed at the standard price.
async function resumePaused(manifest) {
  const paused = manifest.items.filter(i => i.result?.stopReason === 'pause_turn');
  if (!paused.length) return;
  if (!flag('yes')) { console.log(`${paused.length} 人停在 pause_turn，要接著跑（一般 API 計價）請加 --yes：${paused.map(i => i.name).join('、')}`); return; }
  const client = await apiClient();
  for (const item of paused) {
    try {
      const params = JSON.parse(await readFile(resolve(privDir, 'requests', `${item.id}.json`), 'utf8'));
      const first = JSON.parse(await readFile(resolve(privDir, 'raw', `${item.id}.json`), 'utf8'));
      const messages = [...params.messages, { role: 'assistant', content: first.content }];
      let message, usage = {}, rounds = 0;
      while (rounds < 3) {
        rounds++;
        message = await client.messages.stream({ ...params, messages }).finalMessage();
        usage = addUsage(usage, message.usage);
        if (message.stop_reason !== 'pause_turn') break;
        messages.push({ role: 'assistant', content: message.content });
      }
      const before = item.result;
      const merged = { ...message, content: messages.slice(1).flatMap(m => m.content).concat(message.content) };
      await saveResult(manifest, item, merged, { batch: true, rounds: 1 + rounds, usage: addUsage(before.usage, usage) });
      const extra = costOf(usage, manifest.model, { batch: false });
      const c = before.cost;
      item.result.cost = { tokensUSD: +(c.tokensUSD + extra.tokensUSD).toFixed(4), searches: c.searches + extra.searches, searchUSD: +(c.searchUSD + extra.searchUSD).toFixed(4),
        totalUSD: +(c.totalUSD + extra.totalUSD).toFixed(4), resumedOnStandardUSD: extra.totalUSD };
      console.log(`${item.name}: 接續 ${rounds} 輪 → ${message.stop_reason}，多花 US$${extra.totalUSD}`);
    } catch (e) { console.log(`${item.name}: 接續失敗 ${String(e?.message || e).slice(0, 300)}`); }
    await writeFile(manifestPath, json(manifest));
  }
}

async function runChecks(ctx, manifest) {
  if (ctx.source.sha256 !== manifest.source.sha256) throw Error(`檢查要用建立這批時的同一份資料（${manifest.source.label}）；--live 給同一個檔案`);
  if (sha256(ctx.ref) !== manifest.rankingRefSha256 || ctx.templateSha256 !== manifest.originalPrompt.sha256) throw Error('評級參考表或原 PROMPT 跟建立這批時不同');
  const docs = await loadArchive();
  // name -> ranks: the live table can list the same name twice (閻錫山 as general B+ and as minister A-).
  const ref = new Map();
  for (const p of ctx.people) ref.set(p.name, [...(ref.get(p.name) || []), p.refRank]);
  const byId = new Map(ctx.people.map(p => [p.id, p]));
  const out = [];
  for (const item of manifest.items) {
    const draftPath = resolve(draftDir, fileOf(item.id));
    if (!item.result || item.result.error || !existsSync(draftPath)) { out.push({ id: item.id, name: item.name, ok: false, errors: [{ code: 'no_draft', detail: item.result?.error ?? null }], warnings: [] }); continue; }
    const text = await readFile(draftPath, 'utf8');
    if (sha256(text) !== item.result.draftSha256) throw Error(`${item.id}: draft file changed after it was saved`);
    const person = byId.get(item.id);
    const { rendered } = renderPrompt(ctx.template, ctx.ref, person);
    const r = await checkDraft(text, { person, ref, prompt: rendered, stopReason: item.result.stopReason, archiveDocs: docs });
    if (item.result.textBeforeLastSearch > 200) r.warnings.push({ code: 'text_before_search', detail: item.result.textBeforeLastSearch });
    if (item.result.search.queries.length === 0 && manifest.maxSearches > 0) r.warnings.push({ code: 'no_search' });
    out.push({ id: item.id, name: item.name, ok: r.ok, errors: r.errors, warnings: r.warnings, facts: { chars: r.facts.chars, rankChange: r.facts.rankChange ?? null, rankMentions: r.facts.rankMentions, verdict: r.facts.verdict, quotes: r.facts.quotes } });
  }
  await writeFile(resolve(runDir, 'check.json'), json({ format: 'dynasty-deep-analysis-check', schemaVersion: 1, label, checkedAt: new Date().toISOString(), passed: out.filter(o => o.ok).length, failed: out.filter(o => !o.ok).length, results: out }));
  await writeFile(resolve(runDir, 'REVIEW.md'), await reviewPacket(manifest, out));
  for (const o of out) console.log(`${o.ok ? 'PASS' : 'FAIL'} ${o.name}  errors=${o.errors.map(e => e.code).join(',') || '-'}  warnings=${o.warnings.map(w => w.code).join(',') || '-'}`);
  return out;
}

const TYPE = { emperor: '帝王', general: '將領', minister: '名臣' };
async function reviewPacket(manifest, checks) {
  const total = manifest.items.reduce((s, i) => s + (i.result?.cost?.totalUSD || 0), 0);
  // Optional runs/<label>/manual.json: { "<person id>": ["note", ...] } written by whoever read the drafts.
  const manualPath = resolve(runDir, 'manual.json');
  const manual = existsSync(manualPath) ? JSON.parse(await readFile(manualPath, 'utf8')) : {};
  const lines = [`# 校準評級草稿 ${label}（待秉宸審）`, '',
    `模型 ${manifest.model}，effort ${manifest.effort}，網頁搜尋上限 ${manifest.maxSearches} 次／人；原 PROMPT 未改（SHA-256 ${manifest.originalPrompt.sha256.slice(0, 12)}…）。`,
    `資料來源：${manifest.source.label}。這批實際花費 US$${total.toFixed(2)}。`, '',
    '這些都是草稿：還沒寫進網站。評級變動只是模型建議，網站上要由你在「建議定案」按套用才會改。', ''];
  for (const item of manifest.items) {
    const c = checks.find(x => x.id === item.id) || {};
    lines.push(`## ${item.name}（${TYPE[item.type]}・${item.dynasty}・現評 ${item.rank}）`, '');
    if (!item.result || item.result.error) { lines.push(`沒有草稿：${item.result?.error ?? '未執行'}`, ''); continue; }
    const r = item.result;
    lines.push(`- 檢查：${c.ok ? '通過' : '**沒過**'}${c.errors?.length ? `（${c.errors.map(e => `${e.code}${e.detail !== undefined ? `: ${typeof e.detail === 'string' ? e.detail : JSON.stringify(e.detail)}` : ''}`).join('；')}）` : ''}`);
    if (c.facts?.rankChange) lines.push(`- 建議改評級：${c.facts.rankChange}`);
    lines.push(`- 字數 ${r.draftChars}；搜尋 ${r.cost.searches} 次；花費 US$${r.cost.totalUSD}（輸入 ${r.usage.input_tokens}、快取寫 ${r.usage.cache_creation_input_tokens || 0}、快取讀 ${r.usage.cache_read_input_tokens || 0}、輸出 ${r.usage.output_tokens} tokens）`);
    const q = c.facts?.quotes || [];
    const arch = q.filter(x => x.status === 'archive'), unv = q.filter(x => x.status === 'unverified');
    if (arch.length) lines.push(`- 原典引文已在庫存古籍逐字找到：${arch.map(x => `「${x.quote}」（${x.title}）`).join('、')}`);
    if (unv.length) lines.push(`- **引文庫存古籍找不到，要人工核對**：${unv.map(x => `「${x.quote}」`).join('、')}`);
    const other = (c.warnings || []).filter(w => !['quote_unverified', 'rank_change'].includes(w.code));
    if (other.length) lines.push(`- 其他提醒：${other.map(w => `${w.code}${w.detail !== undefined ? ` ${w.detail}` : ''}`).join('；')}`);
    for (const e of r.edits || []) lines.push(`- **交審前修改**（${e.by}）：${e.field === 'desc' ? '簡評' : '判詞'}「${e.before}」→「${e.after}」（${e.reason}）`);
    for (const note of manual[item.id] || []) lines.push(`- **人工核對**：${note}`);
    // code_execution rounds repeat the same query; list each search phrase once.
    const phrases = [...new Set(r.search.queries.filter(x => x.tool === 'web_search' && x.query).map(x => x.query))];
    if (phrases.length) lines.push(`- 搜尋關鍵字：${phrases.map(x => `「${x}」`).join('、')}（讀到 ${r.search.results.length} 個網頁）`);
    const cited = r.search.results.filter(x => x.cited);
    if (cited.length) lines.push(`- 採用的來源：${cited.map(x => `[${x.title || x.url}](${x.url})`).join('、')}`);
    lines.push('', '<details><summary>草稿全文</summary>', '', (await readFile(resolve(draftDir, fileOf(item.id)), 'utf8')).trim(), '', '</details>', '');
  }
  return lines.join('\n') + '\n';
}

function estimate(manifest) {
  const p = PRICE[manifest.model];
  const n = manifest.items.length;
  const promptTok = manifest.items.reduce((s, i) => s + i.promptChars, 0) * 1.1; // rough: ~1.1 tokens per CJK character
  console.log(`${n} 人；prompt 約 ${Math.round(promptTok / n)} tokens／人（粗估）`);
  console.log(`粗估（每人輸出 8k tokens 含思考、搜尋 ${manifest.maxSearches} 次、搜尋結果 20k tokens 輸入）：一般 API 約 US$${((promptTok / n + 20000) * p.input / 1e6 * n + 8000 * p.output / 1e6 * n + n * manifest.maxSearches * SEARCH_USD).toFixed(2)}`);
}

const ctx = await setup();
if (cmd === 'render') {
  const chosen = pick(ctx.people, ctx);
  const manifest = await writeRequests(ctx, chosen);
  for (const i of manifest.items) console.log(`${i.customId} ${i.name} ${i.type} ${i.dynasty} ${i.rank} prompt ${i.promptChars} 字`);
  estimate(manifest);
} else if (cmd === 'trial') {
  if (!flag('yes')) throw Error('trial 會花錢；確認過金額再加 --yes');
  if (usedLabel()) throw Error(`label ${label} 已經送出或跑過；換一個 label，舊紀錄不覆蓋`);
  const chosen = pick(ctx.people, ctx);
  if (chosen.length > 10) throw Error('trial 最多 10 人；全量請用 batch');
  const manifest = await writeRequests(ctx, chosen);
  await runTrial(ctx, manifest);
  await runChecks(ctx, manifest);
} else if (cmd === 'batch') {
  if (!flag('yes')) throw Error('batch 會花錢；確認過金額再加 --yes');
  if (usedLabel()) throw Error(`label ${label} 已經送出或跑過；換一個 label，舊紀錄不覆蓋`);
  // --probe: one or two named people on the public catalog, to see the Batch API accept the request.
  const probe = flag('probe');
  if (probe && (flag('all-missing') || !opt('people'))) throw Error('--probe 只能配 --people（最多 2 人）');
  if (!probe && ctx.source.kind !== 'live') throw Error('全量批次要用正式站的唯讀副本（--live）');
  const chosen = pick(ctx.people, ctx);
  if (probe && chosen.length > 2) throw Error('--probe 最多 2 人');
  const bad = chosen.filter(p => !p.inputsComplete);
  if (bad.length) throw Error(`${bad.length} 人缺 PROMPT 需要的欄位：${bad.slice(0, 5).map(p => p.name).join('、')}…`);
  const manifest = await writeRequests(ctx, chosen);
  await runBatch(manifest);
} else if (cmd === 'status') {
  await batchStatus(await readJson(manifestPath));
} else if (cmd === 'collect') {
  const manifest = await readJson(manifestPath);
  await batchCollect(manifest);
  await resumePaused(manifest);
  await runChecks(ctx, manifest);
} else if (cmd === 'wait') {
  // For a background shell: polls once a minute (status calls are free) until the batch ends, then collects.
  const manifest = await readJson(manifestPath);
  const client = await apiClient();
  const t0 = Date.now();
  for (;;) {
    const b = await client.messages.batches.retrieve(manifest.batch.id);
    manifest.batch.status = b.processing_status; manifest.batch.counts = b.request_counts;
    if (b.processing_status === 'ended') break;
    if (Date.now() - t0 > 26 * 3600 * 1000) throw Error('等超過 26 小時還沒結束');
    await new Promise(r => setTimeout(r, 60 * 1000));
  }
  console.log(`batch ended after ${Math.round((Date.now() - t0) / 60000)} min: ${JSON.stringify(manifest.batch.counts)}`);
  await batchCollect(manifest);
  await resumePaused(manifest);
  await runChecks(ctx, manifest);
  const total = manifest.items.reduce((s, i) => s + (i.result?.cost?.totalUSD || 0), 0);
  console.log(`這批實際花費 US$${total.toFixed(4)}`);
} else if (cmd === 'ping') {
  // Free: confirms the key works and the model is available to this workspace.
  const m = await (await apiClient()).models.retrieve(ctx.model);
  console.log(`金鑰可用；模型 ${m.id}`);
} else if (cmd === 'fix') {
  // Free: applies runs/<label>/fixes.json { "by": "...", "items": { "<id>": { "field": "desc", "value": "...", "reason": "..." } } }.
  // Each edit is recorded on the item (before/after, who, file hashes); the raw API response in private/ keeps the original.
  const manifest = await readJson(manifestPath);
  const fixes = await readJson(resolve(runDir, 'fixes.json'));
  if (!fixes.by) throw Error('fixes.json needs "by" (who made the edits)');
  for (const [id, f] of Object.entries(fixes.items)) {
    const item = manifest.items.find(i => i.id === id);
    if (!item?.result?.draftSha256) throw Error(`${id}: no draft in this run`);
    const path = resolve(draftDir, fileOf(id));
    const text = await readFile(path, 'utf8');
    if (sha256(text) !== item.result.draftSha256) throw Error(`${id}: draft file changed outside the record`);
    const before = parseVerdict(text)[f.field];
    if (before === f.value.trim()) { console.log(`skip ${item.name}: already applied`); continue; }
    const out = replaceVerdictField(text, f.field, f.value);
    await writeFile(path, out);
    const r = item.result;
    r.originalDraftSha256 ??= r.draftSha256;
    (r.edits ??= []).push({ field: f.field, before, after: f.value.trim(), reason: f.reason, by: fixes.by, at: new Date().toISOString(), fromSha256: r.draftSha256, toSha256: sha256(out) });
    r.draftSha256 = sha256(out);
    r.draftChars = [...out].length;
    console.log(`fixed ${item.name} ${f.field}`);
  }
  await writeFile(manifestPath, json(manifest));
  await runChecks(ctx, manifest);
} else if (cmd === 'check') {
  await runChecks(ctx, await readJson(manifestPath));
} else if (cmd === 'estimate') {
  // Free (token counting only): turns a trial's measured usage into a full-batch estimate.
  const manifest = await readJson(manifestPath);
  const client = await apiClient();
  const n = Number(opt('n') || (await readJson(resolve(here, 'inventory.v1.json'))).missingDeepAnalysis);
  const rows = [];
  for (const item of manifest.items.filter(i => i.result && !i.result.error)) {
    const params = JSON.parse(await readFile(resolve(privDir, 'requests', `${item.id}.json`), 'utf8'));
    const bare = await client.messages.countTokens({ model: params.model, system: params.system, messages: params.messages });
    const u = item.result.usage;
    rows.push({ name: item.name, promptTokens: bare.input_tokens, inputTokensBilled: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), outputTokens: u.output_tokens, searches: item.result.cost.searches,
      standardUSD: item.result.cost.totalUSD, batchUSD: costOf(u, manifest.model, { batch: true }).totalUSD,
      // Without web search: the prompt once (no cache hit assumed) plus the same output.
      batchNoSearchUSD: costOf({ input_tokens: bare.input_tokens, output_tokens: u.output_tokens }, manifest.model, { batch: true }).totalUSD,
      sonnetBatchUSD: costOf(u, 'claude-sonnet-5-5', { batch: true }).totalUSD,
      sonnetBatchNoSearchUSD: costOf({ input_tokens: bare.input_tokens, output_tokens: u.output_tokens }, 'claude-sonnet-5-5', { batch: true }).totalUSD });
  }
  const stat = k => { const v = rows.map(r => r[k]); const mean = v.reduce((a, b) => a + b, 0) / v.length; return { perPersonMean: +mean.toFixed(4), perPersonMin: Math.min(...v), perPersonMax: Math.max(...v), fullRunUSD: +(mean * n).toFixed(2) }; };
  const est = { format: 'dynasty-deep-analysis-estimate', schemaVersion: 1, label, people: n, basis: `${rows.length} trial drafts on the standard API; batch = 50% of token prices, web searches at full price; Sonnet figures reuse Opus token counts and are only indicative`,
    rows, trialStandardUSD: +rows.reduce((s, r) => s + r.standardUSD, 0).toFixed(4),
    opusBatchWithSearch: stat('batchUSD'), opusBatchNoSearch: stat('batchNoSearchUSD'), sonnetBatchWithSearch: stat('sonnetBatchUSD'), sonnetBatchNoSearch: stat('sonnetBatchNoSearchUSD') };
  await writeFile(resolve(runDir, 'estimate.json'), json(est));
  console.log(JSON.stringify(est, null, 1));
} else {
  throw Error(`unknown command ${cmd}`);
}
