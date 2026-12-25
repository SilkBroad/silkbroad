// Which catalog entries sell AI inference, of what kind and with which model: the numbers behind /buy-inference.html and
// /sell-inference.html (inference-pages.mjs). Entries are strangers' listings, so everything here is a reading of their
// words. Being too strict only leaves an entry off these pages; it stays in the catalog.

export const KINDS = Object.freeze([
  { slug: 'chat', title: 'Chat and text' },
  { slug: 'image', title: 'Images' },
  { slug: 'audio', title: 'Speech and audio' },
  { slug: 'embeddings', title: 'Embeddings' },
]);

// Model families, matched on a model id ("deepseek-ai/DeepSeek-V4.1-Flash"). First match wins, so gpt-oss, which anyone
// can run, comes before GPT. open: the weights are public, so a seller can run the model on its own hardware.
export const FAMILIES = Object.freeze([
  { slug: 'gpt-oss', title: 'gpt-oss', open: true, re: /gpt-?oss/i },
  { slug: 'claude', title: 'Claude', open: false, re: /claude/i },
  { slug: 'gemma', title: 'Gemma', open: true, re: /gemma/i },
  { slug: 'gemini', title: 'Gemini', open: false, re: /gemini/i },
  { slug: 'deepseek', title: 'DeepSeek', open: true, re: /deepseek/i },
  { slug: 'llama', title: 'Llama', open: true, re: /llama(?!index|parse|\.cpp)/i },
  { slug: 'qwen', title: 'Qwen', open: true, re: /qwen/i },
  { slug: 'glm', title: 'GLM', open: true, re: /\bglm/i },
  { slug: 'kimi', title: 'Kimi', open: true, re: /\bkimi/i },
  { slug: 'mistral', title: 'Mistral', open: true, re: /mi[sx]tral|ministral|magistral|codestral/i },
  { slug: 'minimax', title: 'MiniMax', open: true, re: /minimax/i },
  { slug: 'nemotron', title: 'Nemotron', open: true, re: /nemotron/i },
  { slug: 'grok', title: 'Grok', open: false, re: /\bgrok/i },
  { slug: 'gpt', title: 'GPT', open: false, re: /\b(chat)?gpt-?\d|\bopenai\/(gpt-(?!oss)|o\d)/i },
]);

// Listings that talk about models without running one for the buyer: price lists, status pages, audits, routers' advice.
const ABOUT = /\b(pric(?:e|es|ing) (?:comparison|table|index|fixing|benchmark)|compare .{0,40}pric|(?:listing|llm|token|api|gpu) prices|pricing (?:data|table)|pricing:|status api|live status|provider status|crawlers?|robots\.txt|llms\.txt|audit(?:s|or)?|list(?:s)? (?:the|all|of|available|models|tracked)|model (?:list|catalog(?:ue)?|directory)|recommendations?|which model|notari[sz]e|attestation|token count(?:er|ing)?|count(?:s)? tokens|estimat(?:e|es|or)|leaderboard|benchmarks?|prompt[- ]injection|top[- ]?up|credits? (?:to|pack)|api key for|settings\.json|skill\.md|QA|catalogue|unit prices|prompt (?:styles|templates)|chunks?|drift|cost the)\b/i;
const CHAT = /\b(chat[- ]completions?|chat replies|text completions?|(?:llm|ai|text) (?:inference|completions?|chat|generation)|(?:messages|responses) (?:api|llm)|messages compatible|openai-compatible (?:llm )?inference|chat (?:api|with|model))\b/i;
const IMAGE = /\b(image (?:generation|generator|editing)|(?:generat|creat|edit|mak)(?:e|es|ing) (?:or edits? |or generates? )?(?:an? |one |ai |up to \w+ )?(?:[\w-]+ ){0,2}(?:images?|pictures?)|text[- ]to[- ](?:image|picture)|image[- ]to[- ]image|image from (?:a )?text)\b/i;
const AUDIO = /\b(text[- ]to[- ]speech|tts|speech[- ]to[- ]text|speech (?:generation|synthesis)|music generation|(?:generat|creat)(?:e|es|ing) (?:an? )?(?:[\w-]+ ){0,2}(?:music|songs?|speech|sound effects?)|sound effects? generation|transcri(?:be|bes|ption)[^.]{0,40}\baudio|audio transcription|whisper)\b/i;
const EMBED = /\b(text|semantic|multilingual|generate|vector|openai-compatible|sentence)\b[^.]{0,40}\bembeddings?\b|\bembeddings? (?:api|vectors?|of|for|model)\b|\bembedding vector/i;
// Tools that take a finished file, not a model: captions, downloads, format conversion.
const MEDIA_TOOL = /\b(youtube|tiktok|captions?|subtitles?|download(?:er|s)?|remux|resize|convert (?:an? )?(?:image|video|audio)|open graph|og image|screenshot|qr code|satellite|metadata|search)\b/i;

const isMessages = v => Array.isArray(v) && v.length > 0 && v.every(m => m && typeof m === 'object' && typeof m.role === 'string');

// The kind of inference an entry sells, or '' when it does not read as one.
export function inferenceKind(entry) {
  const d = String(entry.description ?? ''), x = entry.example ?? {};
  if (/\bdeprecated\b/i.test(d)) return '';
  if (isMessages(x.messages) && CHAT.test(d)) return 'chat';
  if (ABOUT.test(d)) return '';
  if (EMBED.test(d) && !isMessages(x.messages)) return 'embeddings';
  if (isMessages(x.messages) || (typeof x.model === 'string' && 'max_output_tokens' in x)) return 'chat';
  if (!MEDIA_TOOL.test(d)) {
    if (IMAGE.test(d)) return 'image';
    if (AUDIO.test(d)) return 'audio';
  }
  return CHAT.test(d) && !MEDIA_TOOL.test(d) ? 'chat' : '';
}

const MANY = /\b(\d{2,}\+? (?:[\w-]+ ){0,3}models|hundreds of|many models|catalog models|model catalog|any model|(?:open|frontier)[\w ]* models|models?:)/i;

// The one model family an entry sells, or '' for a gateway to many models and for listings that name none.
export function modelFamily(entry) {
  const d = String(entry.description ?? ''), model = String(entry.example?.model ?? '');
  const named = FAMILIES.filter(f => f.re.test(d));
  if (MANY.test(d) || named.length > 1) return '';
  const own = FAMILIES.find(f => f.re.test(model));
  if (named.length === 1) return named[0].slug;
  return own && !/\bmodel (?:selected|chosen)|chosen model|model in the body/i.test(d) ? own.slug : '';
}

const median = a => { const s = [...a].sort((x, y) => x - y); return s[(s.length - 1) >> 1]; };

// Totals of a group of entries. buyers adds up each endpoint's paying wallets, so one wallet that paid two endpoints
// counts twice. calls and sellers are null when the catalog does not carry them (older connector).
export function totals(entries) {
  const used = entries.filter(e => e.buyers > 0);
  return {
    endpoints: entries.length,
    used: used.length,
    sellers: entries.every(e => e.seller) ? new Set(entries.map(e => e.seller)).size : null,
    buyers: used.reduce((s, e) => s + e.buyers, 0),
    calls: used.some(e => e.calls) ? used.reduce((s, e) => s + (e.calls ?? 0), 0) : null,
    from: Math.min(...entries.map(e => e.price)),
    median: median(entries.map(e => e.price)),
  };
}

// Catalog entries -> the inference market, or null when there is none to show. entries keep the catalog's order
// (most used first) and gain kind and family. kinds and families are sorted by calls, then buyers.
export function inferenceMarket(entries) {
  const list = [];
  for (const e of entries) {
    const kind = inferenceKind(e);
    if (kind) list.push({ ...e, kind, family: kind === 'chat' ? modelFamily(e) : '' });
  }
  if (!list.length) return null;
  const group = (defs, key) => defs.map(d => ({ ...d, list: list.filter(e => e[key] === d.slug) })).filter(g => g.list.length)
    .map(({ list: own, ...d }) => ({ ...d, ...totals(own) })).sort((a, b) => (b.calls ?? 0) - (a.calls ?? 0) || b.buyers - a.buyers);
  return {
    entries: list, total: totals(list), kinds: group(KINDS, 'kind'), families: group(FAMILIES, 'family'),
    gateways: totals(list.filter(e => e.kind === 'chat' && !e.family)),
    busiest: [...list].sort((a, b) => (b.calls ?? b.buyers ?? 0) - (a.calls ?? a.buyers ?? 0)).slice(0, 10).filter(e => e.buyers > 0),
  };
}
