// Shared pieces for the deepAnalysis (校準評級) drafts made through the Claude API.
// Nothing here writes to the website or reads credentials.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = dirname(fileURLToPath(import.meta.url));
export const repo = resolve(here, '..');
export const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
export const RANKS = ['S+', 'S', 'S-', 'A+', 'A', 'A-', 'B+', 'B', 'B-', 'C+', 'C', 'C-', 'D'];
export const TYPE_LABEL = { emperor: '帝王', general: '將領', minister: '名臣' };

// Same hash the website uses for static legends (backend/index.html generateId).
export function generateId(type, name) {
  let h = 0;
  for (const c of `${type}_${name}`) h = (Math.imul(31, h) + c.charCodeAt(0)) | 0;
  return `${type}_${name}_${Math.abs(h)}`;
}

// The original calibration PROMPT lives in backend/index.html (_loadCalibrationContent).
// It is copied byte-for-byte, never edited; drafts bind its SHA-256.
const OPEN = 'const prompt = `你是一位極具學術嚴謹度的「歷史名錄總評官」';
const CLOSE_TAIL = '繁體中文，保持學術嚴謹度。`;';
export const PLACEHOLDERS = ['${rankingRef}', '${legend.name}', '${typeLabel}', '${legend.rank}', '${legend.title}', '${legend.tag}', '${legend.desc}', '${legend.poem}'];

export async function loadTemplate() {
  // Git stores LF; a Windows checkout (core.autocrlf) may show CRLF. Use the committed bytes.
  const html = (await readFile(resolve(repo, 'backend/index.html'), 'utf8')).replace(/\r\n/g, '\n');
  const fn = html.indexOf('async function _loadCalibrationContent(id)');
  if (fn < 0) throw Error('calibration_function_not_found');
  const start = html.indexOf(OPEN, fn);
  const end = html.indexOf(CLOSE_TAIL, start);
  if (start < 0 || end < 0) throw Error('calibration_prompt_not_found');
  const template = html.slice(start + 'const prompt = `'.length, end + CLOSE_TAIL.length - 2);
  const found = template.match(/\$\{[^}]*\}/g) || [];
  if (found.join('|') !== ['${rankingRef}', '${legend.name}', '${typeLabel}', '${legend.rank}', '${legend.title}', '${legend.tag}', '${legend.desc}', '${legend.poem}'].join('|')) throw Error('calibration_prompt_placeholders_changed');
  if (template.includes('`') || template.includes('\\')) throw Error('calibration_prompt_has_escapes');
  return { template, sha256: sha256(template) };
}

// '【現有人物評級參考表】\n' + allLegends.join('、'), in website order: static then custom, mod.rank wins.
export function rankingRef(people) {
  return '【現有人物評級參考表】\n' + people.map(p => `${p.name}(${p.refRank})`).join('、');
}

// Render exactly what the website would send, split so the shared prefix
// (intro + ranking table) can be cached. prefix + suffix === rendered.
export function renderPrompt(template, ref, legend) {
  const cut = template.indexOf('${rankingRef}') + '${rankingRef}'.length;
  const values = { '${rankingRef}': ref, '${legend.name}': legend.name, '${typeLabel}': TYPE_LABEL[legend.type], '${legend.rank}': legend.rank, '${legend.title}': legend.title, '${legend.tag}': legend.tag, '${legend.desc}': legend.desc, '${legend.poem}': legend.poem };
  for (const [k, v] of Object.entries(values)) if (typeof v !== 'string') throw Error(`missing_input ${k} for ${legend.id}`);
  const fill = s => s.replace(/\$\{(rankingRef|legend\.\w+|typeLabel)\}/g, m => values[m]);
  const prefix = fill(template.slice(0, cut)), suffix = fill(template.slice(cut));
  return { prefix, suffix, rendered: prefix + suffix };
}

export async function loadStaticLegends() {
  const src = await readFile(resolve(repo, 'backend/static/data/legends.js'), 'utf8');
  const list = new Function(`${src};return staticLegendsData;`)();
  return list.map(l => ({ ...l, id: generateId(l.type, l.name) }));
}

const hasText = v => typeof v === 'string' && v.trim().length > 0;

// people: [{ id, name, type, dynasty, rank (legend.rank as the prompt sees it), refRank,
//            title, tag, desc, poem, record: 'static'|'custom', inputsComplete, has: {...} }]
// source kinds:
//   live    : the website's userdata document (customLegends + modifiedLegends), read-only copy
//   catalog : analysis-batch-50/catalog.v1.json (revision 4, public fields only) + static legends
export async function loadPeople(source) {
  const statics = await loadStaticLegends();
  if (source.kind === 'live') {
    const doc = source.document;
    const mods = doc.modifiedLegends || {};
    const base = [...statics.map(l => ({ ...l, record: 'static' })), ...(doc.customLegends || []).map(l => ({ ...l, record: 'custom' }))];
    return base.map(g => {
      const mod = mods[g.id];
      const merged = mod ? { ...g, ...mod, id: g.id } : g;
      const p = {
        id: g.id, name: merged.name, type: merged.type, dynasty: merged.dynasty || g.dynasty || '', record: g.record,
        rank: merged.rank, refRank: (mod && mod.rank) ? mod.rank : g.rank,
        title: merged.title, tag: merged.tag, desc: merged.desc, poem: merged.poem,
        has: { deepAnalysis: hasText(mod?.deepAnalysis), analysis: hasText(mod?.analysis), soulEssence: hasText(mod?.soulEssence), stats: Array.isArray(mod?.stats) },
      };
      p.inputsComplete = ['name', 'type', 'rank', 'title', 'tag', 'desc', 'poem'].every(k => typeof p[k] === 'string') && Boolean(TYPE_LABEL[p.type]);
      return p;
    });
  }
  if (source.kind === 'catalog') {
    const catalog = source.catalog;
    const byId = new Map(statics.map(l => [l.id, l]));
    return catalog.figures.map(f => {
      const s = byId.get(f.id);
      const p = {
        id: f.id, name: f.name, type: f.type, dynasty: f.dynasty, record: s ? 'static' : 'custom',
        // The catalog stores the effective (possibly modified) rank; tag/desc/poem only exist for static records.
        rank: f.rank, refRank: f.rank, title: f.title,
        tag: s?.tag, desc: s?.desc, poem: s?.poem,
        has: { deepAnalysis: !f.missing.deepAnalysis, analysis: !f.missing.analysis, soulEssence: !f.missing.soulEssence, stats: !f.missing.stats },
      };
      p.inputsComplete = Boolean(s);
      return p;
    });
  }
  throw Error('unknown_source_kind');
}

export async function loadSource(args) {
  if (args.live) {
    const text = await readFile(resolve(args.live), 'utf8');
    return liveSource(JSON.parse(text.replace(/^﻿/, '')), sha256(text));
  }
  const path = resolve(repo, 'analysis-batch-50/catalog.v1.json');
  const text = await readFile(path, 'utf8');
  const catalog = JSON.parse(text);
  return { kind: 'catalog', catalog, label: `analysis-batch-50/catalog.v1.json revision ${catalog.revision}`, revision: catalog.revision, sha256: sha256(text) };
}

// Two shapes of the live data: the userdata document itself, or the website's 全功能備份
// (persistence.js handleDownloadJSON → { format: 'dynasty-backup', data: { customLegends, modifiedLegends, … } }).
export function liveSource(parsed, sha) {
  if (parsed?.format === 'dynasty-backup') {
    if (parsed.schemaVersion !== 1 || !parsed.data || typeof parsed.data.modifiedLegends !== 'object' || !Array.isArray(parsed.data.customLegends)) throw Error('全功能備份格式不認得（要 schemaVersion 1，含 customLegends 與 modifiedLegends）');
    return { kind: 'live', document: parsed.data, label: `全功能備份 ${parsed.exportedAt}`, revision: parsed.exportedAt, sha256: sha };
  }
  if (!parsed || typeof parsed.modifiedLegends !== 'object' || !Array.isArray(parsed.customLegends)) throw Error('正式站資料要含 customLegends 與 modifiedLegends');
  return { kind: 'live', document: parsed, label: `live userdata revision ${parsed.revision}`, revision: parsed.revision, sha256: sha };
}

// Website's own parser for the 【建議定案】 block (backend/index.html renderApplyPanel).
export function parseVerdict(streamText) {
  const sectionMatch = streamText.match(/【建議定案】([\s\S]+)$/);
  const section = sectionMatch ? sectionMatch[1] : streamText.slice(-400);
  const grab = (label, others) => section.match(new RegExp(`${label}[：:]\\*{0,2}\\s*(.+?)(?=\\s*(?:${others})[：:]|[\\n\\r]|$)`));
  const clean = s => s ? s.replace(/\*\*/g, '').trim() : s;
  const out = { hasSection: Boolean(sectionMatch) };
  const fields = { rank: ['評級', '稱號|標籤|簡評|判詞'], title: ['稱號', '評級|標籤|簡評|判詞'], tag: ['標籤', '評級|稱號|簡評|判詞'], desc: ['簡評', '評級|稱號|標籤|判詞'], poem: ['判詞', '評級|稱號|標籤|簡評'] };
  for (const [key, [label, others]] of Object.entries(fields)) { const m = grab(label, others); if (m) out[key] = clean(m[1]); }
  return out;
}

// Replaces one field's value inside the last 【建議定案】 section, nowhere else in the draft.
// Used for recorded post-edits (an over-long 簡評); the rank is never edited this way.
export function replaceVerdictField(text, field, value) {
  const label = { desc: '簡評', poem: '判詞' }[field];
  if (!label) throw Error(`field ${field} cannot be edited`);
  if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) throw Error('value must be one non-empty line');
  const at = text.lastIndexOf('【建議定案】');
  if (at < 0) throw Error('no 【建議定案】 section');
  const section = text.slice(at);
  const re = new RegExp(`^([\\s*]*${label}[\\s*]*[：:][\\s*]*)(.*?)(\\**\\s*)$`, 'gm');
  const hits = [...section.matchAll(re)];
  if (hits.length !== 1) throw Error(`${label} line found ${hits.length} times in 【建議定案】`);
  const h = hits[0];
  return text.slice(0, at) + section.slice(0, h.index) + h[1] + value.trim() + h[3] + section.slice(h.index + h[0].length);
}

export function slugOf(person) { return person.id; }
