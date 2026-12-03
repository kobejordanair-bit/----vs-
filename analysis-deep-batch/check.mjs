// Checks one deepAnalysis (校準評級) draft before it goes to the owner for review.
// errors   : the draft must be redone or fixed; it is not offered for publication.
// warnings : a person has to look (unverified quotation, rank change, unusual length).
// No network, no writes.
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { repo, RANKS, parseVerdict } from './lib.mjs';

const RANK_RE = '(S\\+|S-|S|A\\+|A-|A|B\\+|B-|B|C\\+|C-|C|D)';
const STEPS = ['第一步', '第二步', '第三步', '第四步'];
// Characters that only exist in simplified Chinese (none is a traditional form or a common name character).
const SIMPLIFIED = new Set([...'们这国说时发经对过来没车东书长门问间见让认语话请读转边远还进运选连关开头买卖电节礼师体战乐华军农兴历县区处备复够强录张归总惊报击护拥据数断无杀权构标气汉济满乌热爱现产亲观计论设证识谁调财责贤败货质购贵资赵轻较辞达违迟递邓郑钱铁银错闭闻队阳阴陆陈际难须领题飞马验鱼鸟齐龙']);
// Common variant pairs between the Wikisource archive and modern traditional text.
const VARIANTS = { 爲: '為', 眞: '真', 説: '說', 衞: '衛', 敎: '教', 羣: '群', 卽: '即', 旣: '既', 黄: '黃', 鄕: '鄉', 靑: '青', 産: '產', 淸: '清', 嘆: '歎', 峯: '峰', 綫: '線', 麽: '麼', 吿: '告', 敍: '敘', 叙: '敘', 姦: '奸', 冲: '沖', 啓: '啟', 戸: '戶', 兖: '兗', 硏: '研', 却: '卻', 脩: '修', 雞: '鷄', 迴: '回', 竝: '並', 并: '並' };
const PUNCT = /[\s\p{P}\p{S}]/gu;
export const normalize = s => [...s.replace(PUNCT, '')].map(c => VARIANTS[c] || c).join('');
const cjkCount = s => (s.match(/[\p{Script=Han}]/gu) || []).length;

let archive = null;
// Flattened archive text: base text (commentary 〔…〕 removed) and full text, both normalized.
export async function loadArchive() {
  if (archive) return archive;
  const dir = resolve(repo, 'backend/static/data/history/archive-books');
  archive = [];
  for (const f of (await readdir(dir)).filter(f => f.endsWith('.json')).sort()) {
    const book = JSON.parse(await readFile(resolve(dir, f), 'utf8'));
    for (const d of book.documents) {
      if (typeof d.text !== 'string') continue;
      archive.push({ book: String(book.bookId || f.replace('.json', '')).replace(/^book:/, ''), title: d.title, revisionUrl: d.revisionUrl, base: normalize(d.text.replace(/〔[^〕]*〕/g, '')), full: normalize(d.text) });
    }
  }
  return archive;
}

export function findQuote(docs, needle) {
  const n = normalize(needle);
  for (const d of docs) if (d.base.includes(n)) return { book: d.book, title: d.title, revisionUrl: d.revisionUrl };
  for (const d of docs) if (d.full.includes(n)) return { book: d.book, title: d.title, revisionUrl: d.revisionUrl, inCommentary: true };
  return null;
}

// ref: Map name -> current rank (the table the prompt showed). person: { name, rank }.
// prompt: the rendered user prompt (quotes of the prompt itself are not source quotes).
export async function checkDraft(text, { person, ref, prompt = '', stopReason = 'end_turn', archiveDocs = null }) {
  const errors = [], warnings = [], facts = {};
  const err = (code, detail) => errors.push(detail === undefined ? { code } : { code, detail });
  const warn = (code, detail) => warnings.push(detail === undefined ? { code } : { code, detail });

  if (stopReason !== 'end_turn') err('stop_reason', stopReason);
  if (typeof text !== 'string' || !text.trim()) { err('empty'); return { ok: false, errors, warnings, facts }; }

  facts.chars = [...text].length;
  if (facts.chars < 900) err('too_short', facts.chars);
  else if (facts.chars < 1100 || facts.chars > 2500) warn('unusual_length', facts.chars);

  for (const step of STEPS) if (!text.includes(step)) err('missing_step', step);
  // Order is judged on the step headings; a forward reference (「見第三步」) inside step one is fine.
  const stepAt = s => { const h = text.match(new RegExp(`^[#*\\s]*${s}`, 'm')); return h ? h.index : text.indexOf(`${s}【`) >= 0 ? text.indexOf(`${s}【`) : text.indexOf(s); };
  const order = STEPS.map(stepAt);
  if (order.every(i => i >= 0) && order.some((i, k) => k && i < order[k - 1])) err('steps_out_of_order');

  // 【建議定案】 parsed exactly the way the website does it.
  const v = parseVerdict(text);
  facts.verdict = v;
  if (!v.hasSection) err('missing_verdict_section');
  else if (text.lastIndexOf('【建議定案】') < Math.max(...order)) err('verdict_not_last');
  if (!RANKS.includes(v.rank)) err('verdict_rank_invalid', v.rank ?? null);
  // The website's parser lets an empty field swallow the next line (標籤： → "簡評：…"),
  // so also require every label on its own line with a value.
  const section = v.hasSection ? text.slice(text.lastIndexOf('【建議定案】')) : '';
  const LABELS = { rank: '評級', title: '稱號', tag: '標籤', desc: '簡評', poem: '判詞' };
  for (const [k, label] of Object.entries(LABELS)) {
    const line = section.match(new RegExp(`^[\\s*]*${label}[\\s*]*[：:][\\s*]*(.*)$`, 'm'));
    const bled = typeof v[k] === 'string' && /(評級|稱號|標籤|簡評|判詞)[：:]/.test(v[k]);
    if (!line || !line[1].replace(/\*/g, '').trim() || bled) { if (k !== 'rank' || RANKS.includes(v.rank)) err('verdict_field_missing', k); }
  }
  if (v.desc && cjkCount(v.desc) > 50) err('desc_over_50', cjkCount(v.desc));
  if (v.poem && cjkCount(v.poem) > 20) err('poem_over_20', cjkCount(v.poem));
  if (v.title && [...v.title].length > 12) warn('title_long', v.title);
  if (RANKS.includes(v.rank) && person?.rank && v.rank !== person.rank) {
    facts.rankChange = `${person.rank} → ${v.rank}`;
    warn('rank_change', facts.rankChange);
  }

  // Body hygiene.
  if (/https?:\/\/|www\./i.test(text)) err('url_in_text');
  if (/\[\d+\]|【\d+】|<cite|citation/i.test(text)) err('citation_marker');
  const simp = [...text].filter(c => SIMPLIFIED.has(c));
  if (simp.length > 3) err('simplified_chinese', [...new Set(simp)].join(''));
  if (/^\s*(好的|當然|以下是|我將|讓我)/.test(text)) warn('preamble');

  // Ranks quoted for other people must match the reference table. ref: name -> rank, or name -> [ranks]
  // when the live table has the same name twice (閻錫山 B+ and A-).
  const ranksOf = n => [].concat(ref.get(n) ?? []);
  const names = [...ref.keys()].sort((a, b) => b.length - a.length);
  // Short forms: table names carry aliases (宋徽宗（趙佶）, 天祚帝(耶律延禧)) and variants (完顔);
  // (名臣)/(將領) only marks a second entry for the same person (陸遜 and 陸遜(名臣)).
  const fold = s => s.replace(/顔/g, '顏');
  const IDENTITY = /^(名臣|將領|帝王)$/;
  const baseOf = n => fold(n.replace(/[（(][^）)]*[）)]/g, '').trim());
  const aliases = [];
  for (const n of names) {
    aliases.push([baseOf(n), n]);
    for (const inner of n.matchAll(/[（(]([^）)]+)[）)]/g)) if (!IDENTITY.test(inner[1].trim())) aliases.push([fold(inner[1].trim()), n]);
  }
  const sameBase = n => names.filter(x => baseOf(x) === baseOf(n));
  // exact: the mention is a whole name or alias; otherwise it only matches a name's tail (世宗 → 明世宗, maybe 金世宗).
  const shortHits = nm => {
    const f = fold(nm.replace(/(等人|等)$/, ''));
    for (let len = f.length; len >= 2; len--) {
      const suf = f.slice(-len);
      const eq = aliases.filter(([a]) => a === suf);
      if (eq.length) return { hits: [...new Set(eq.flatMap(([, n]) => sameBase(n)))], exact: true };
      const tail = aliases.filter(([a]) => a.endsWith(suf));
      if (tail.length) return { hits: [...new Set(tail.map(([, n]) => n))], exact: false };
    }
    return { hits: [], exact: false };
  };
  const seen = new Set();
  facts.rankMentions = 0;
  for (const m of text.matchAll(new RegExp(`([\\p{Script=Han}·]{2,12})(?:[（(](?:名臣|將領|帝王)[）)])?\\s*[（(]\\s*${RANK_RE}\\s*級?\\s*[）)]`, 'gu'))) {
    const [, raw, rank] = m;
    // Headings like 「向上（A+）為何搆不著」 or 「維持（A）」 name a tier, and 「到他（C-）」 the person himself.
    if (/(向上|向下|往上|往下|向上看|向下看|上方|下方|上檔|下檔|同檔|本檔|一檔|現評|現行|目前|建議|維持|調為|升為|降為|定為|評為|列為|檔次|評級|等級|對照|對標|防線|類|他|她)$/.test(raw)) continue;
    // 「曾國藩名臣（S+）」「陸遜將領版（A+）」: the identity word follows the name.
    const nm = raw.replace(/的?(名臣|將領|帝王)(版|身分|身份)?$/, '');
    if (nm.length < 2) continue;
    facts.rankMentions++;
    const hit = names.find(n => nm.endsWith(n));
    const { hits, exact } = hit ? { hits: sameBase(hit), exact: true } : shortHits(nm);
    if (!hits.length) { if (!seen.has(nm)) warn('rank_mention_not_in_table', `${raw}(${rank})`); seen.add(nm); continue; }
    if (person && hits.includes(person.name)) continue; // its own current or proposed rank, under either entry
    if (hits.some(n => ranksOf(n).includes(rank))) continue;
    const table = hits.map(n => `${n} ${ranksOf(n).join('/')}`).join('、');
    if (exact) err('rank_mismatch', `${raw}(${rank}) but table has ${table}`);
    else warn('rank_mention_ambiguous', `${raw}(${rank}); table has ${table}`);
  }

  // 「…」 is used both for terms (「開皇之治」) and for quotations. Treat it as a quotation when
  // an attribution word comes right before it (史稱、《漢書》載、上疏曰…) or it is a sentence
  // with internal punctuation; quotations are verified against the fixed-revision archive.
  const quotes = [];
  const promptNorm = normalize(prompt);
  for (const m of text.matchAll(/「([^「」]{2,300})」/g)) {
    const q = m[1];
    if (cjkCount(q) < 6) continue; // short labels (「特約評論員」) are not worth an archive lookup
    if ([v.title, v.tag, v.desc, v.poem, person?.title, person?.tag].some(x => x && normalize(x) === normalize(q))) continue;
    const before = text.slice(Math.max(0, m.index - 12), m.index);
    const cued = /(曰|云|稱|載|記|言|評|謂|書|語|詔|奏|疏|嘆|歎|贊|論|諡|銘)[：:，,]?\s*$|》[^。」]{0,8}[：:]?\s*$/.test(before);
    const sentence = /[，；：,;]/.test(q) && cjkCount(q) >= 6;
    if (!cued && !sentence) { quotes.push({ quote: q, status: 'term' }); continue; }
    if (promptNorm.includes(normalize(q))) { quotes.push({ quote: q, status: 'prompt' }); continue; }
    quotes.push({ quote: q, status: 'pending', cued });
  }
  if (quotes.some(q => q.status === 'pending')) {
    const docs = archiveDocs || await loadArchive();
    for (const q of quotes.filter(q => q.status === 'pending')) {
      const found = findQuote(docs, q.quote);
      if (found) Object.assign(q, { status: 'archive', ...found });
      else { q.status = 'unverified'; warn('quote_unverified', q.quote); }
    }
  }
  facts.quotes = quotes;
  return { ok: errors.length === 0, errors, warnings, facts };
}
