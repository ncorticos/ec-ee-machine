// EC&EE Machine results gatekeeper — Cloudflare Worker (free tier is enough).
//
// Why this exists: the quiz page is static (GitHub Pages) and cannot keep a
// secret, so it cannot write to GitHub directly. This worker holds the GitHub
// token server-side, checks the per-class code the teacher announces in the
// room, validates the payload, and stores one JSON file per attempt in the
// PRIVATE quiz-results repo. The teacher reads results on github.com (login).
//
// Setup (5 min, teacher's accounts):
//  1. GitHub: Settings > Developer settings > Personal access tokens >
//     Fine-grained > Generate new token. Repository access: "Only select
//     repositories" > quiz-results. Permissions > Contents: Read and write.
//     Copy the token (ghp_/github_pat_...).
//  2. Cloudflare: Workers & Pages > Create Worker > paste this file > Deploy.
//     Or (recommended for updates) connect the Worker to the ec-ee-machine repo:
//     Settings > Build > Connect; wrangler.toml there deploys this file on every merge.
//  3. Worker > Settings > Variables: add secret GITHUB_TOKEN (the token),
//     text CLASS_CODE (one code per class, comma-separated, e.g.
//     AULA0,TURMAC,TURMAD — announce each class its own code),
//     text REPO (e.g. ncorticos/quiz-results).
//  4. Put the worker URL in BAKED_SUBMIT in index.html (done for
//     https://quiz-results.ncorticos.workers.dev); a ?submit=<worker-url> link
//     overrides it. The page sends the lecture as class code (Lecture00, Lecture01…),
//     so CLASS_CODE should list those; a ?code=<code> link overrides it.
//
// Optional — Portuguese translation of the bank with Gemma (teacher only):
//  5. Worker > Settings > Bindings > Add > Workers AI, variable name AI.
//  6. Worker > Settings > Variables: add secret TEACHER_CODE (your own code,
//     NOT 3016 — that one is readable in the page source; not a class code).
//  7. In the quiz page: 03 Bank > unlock > "Portuguese translation (Gemma)".
//     Review/correct the text, download bank-pt.json and upload it to the
//     ec-ee-machine repo root (GitHub > Add file > Upload files).
//
// Class results as CSV (teacher only; needs steps 1–3 and the TEACHER_CODE of step 6):
//  8. In the quiz page: 04 Results > unlock with 3016 > type the Worker teacher code
//     and press Enter: the list of attempts (with averages by lecture and by group)
//     appears; "Download CSV" downloads every attempt stored in quiz-results.
//  9. LAB groups and their members (first name and surname) are in the page itself
//     (LAB_GROUPS in index.html); nothing to set up here.
// 10. LAB submissions (5 per lab group, PDF up to 10 MB or a link) and the teacher's
//     0–5 points per group for the 5 submissions and the Presentation: nothing to set up.
//     Files go to lab/files/, the list and the open/closed state to lab/index.json in
//     quiz-results. Open or close each submission in 04 Results > Lab submissions.

const GH = "https://api.github.com";
const RES_FALLBACK_MAX = 40; // per-file reads when GraphQL is unavailable (Workers free plan: 50 subrequests)
const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const TR_SYSTEM = `You translate multiple-choice questions for a university course in architecture (Environmental Comfort & Energy Efficiency, Lisbon School of Architecture, ULisboa) from English into European Portuguese (pt-PT, Acordo Ortográfico de 1990). Never use Brazilian Portuguese spelling, vocabulary or grammar (use "projeto", "equipa", "registo", "facto", "ecrã", "utilizador", enclitic pronouns, "está a aumentar" not "está aumentando").
Use the technical vocabulary of Portuguese building regulations and practice (REH, RECS, SCE, LNEC, ADENE): envolvente, vão envidraçado, ponte térmica, coeficiente de transmissão térmica, fator solar, sombreamento, inércia térmica, ganhos solares, conforto térmico, ventilação natural, desempenho energético, certificado energético, zona climática.
Keep proper names, acronyms, codes and references unchanged (IPCC, UNEP, EN 12831, ISO 7730, L.01, Köppen Csb). Keep every number and unit; write decimals with a comma (0.35 -> 0,35).
Translate the meaning exactly. Do not add, remove, merge or reorder questions or options, and do not make the correct option easier to spot (keep options parallel in length and style).
Reply with JSON only, no comments: {"items":[{"q":"...","opts":["...","...","...","..."]}]} with the same number of items, in the same order, each with exactly 4 options.`;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...CORS } });
}

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin);
}

const ID_RE = /^[A-Za-z0-9-]{1,40}$/;

function b64decode(b64) { // base64 -> UTF-8 text
  const bin = atob(String(b64 || "").replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

const ghHeaders = (env, accept = "application/vnd.github+json") => ({
  Authorization: `Bearer ${env.GITHUB_TOKEN}`,
  Accept: accept,
  "Content-Type": "application/json",
  "User-Agent": "quizzes-machine-worker",
});

const isItem = (it, qMax, oMax) =>
  it && typeof it.q === "string" && it.q.trim() && it.q.length <= qMax &&
  Array.isArray(it.opts) && it.opts.length === 4 &&
  it.opts.every((o) => typeof o === "string" && o.trim() && o.length <= oMax);

// First {"items": ...} object in the model text that parses (tolerates prose or code fences around it).
function pickItems(text) {
  if (text && typeof text === "object") return text;
  const s = String(text || "");
  try { return JSON.parse(s); } catch { /* search below */ }
  for (const m of s.matchAll(/\{\s*"items"\s*:/g)) {
    for (let e = s.lastIndexOf("}"); e > m.index; e = s.lastIndexOf("}", e - 1)) {
      try { return JSON.parse(s.slice(m.index, e + 1)); } catch { /* shorter */ }
    }
  }
  return null;
}

async function translate(b, env) {
  if (!env.TEACHER_CODE || b.code !== env.TEACHER_CODE) return json({ ok: false, error: "code" }, 403);
  if (!env.AI) return json({ ok: false, error: "no AI binding" }, 500);
  const items = b.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 20 || !items.every((it) => isItem(it, 1500, 600))) {
    return json({ ok: false, error: "shape" }, 400);
  }
  let out;
  try {
    out = await env.AI.run(MODEL, {
      messages: [
        { role: "system", content: TR_SYSTEM },
        { role: "user", content: JSON.stringify({ items: items.map(({ q, opts }) => ({ q, opts })) }) },
      ],
      max_tokens: 6000,
      temperature: 0.2,
      chat_template_kwargs: { enable_thinking: false },
    });
  } catch (e) {
    return json({ ok: false, error: "ai", detail: String(e).slice(0, 200) }, 502);
  }
  const got = pickItems(out?.choices?.[0]?.message?.content ?? out?.response ?? out);
  const tr = got && Array.isArray(got.items) ? got.items : null;
  if (!tr || tr.length !== items.length || !tr.every((it) => isItem(it, 3000, 1200))) {
    return json({ ok: false, error: "model output" }, 502);
  }
  return json({ ok: true, model: MODEL, items: tr.map((it) => ({ q: it.q.trim(), opts: it.opts.map((o) => o.trim()) })) });
}

const pickRecord = (o) => o && typeof o === "object" && typeof o.id === "string" ? {
  id: o.id, date: String(o.date || ""), class: String(o.class || ""), name: String(o.name || ""),
  group: String(o.group || ""), bank: String(o.bank || ""), n: o.n, score: o.score, pct: o.pct,
  secs: o.secs || 0, detail: String(o.detail || ""), uni: String(o.uni || ""),
} : null;
const parseRecord = (text) => { try { return pickRecord(JSON.parse(text)); } catch { return null; } };

// Every attempt in quiz-results/results/: one GraphQL call for the whole folder, REST file by file as fallback.
/* ---------- names already used (Warsaw): suggestions for the Name box ---------- */
// Learned from the attempts stored in results/: each student picks the same spelling next time.
let NAMES = null, NAMES_AT = 0;
const foldName = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[ßøłđðæœıþ]/g, c => ({ "ß": "ss", "ø": "o", "ł": "l", "đ": "d", "ð": "d", "æ": "ae", "œ": "oe", "ı": "i", "þ": "th" })[c]).replace(/\s+/g, " ").trim();
async function knownNames(env) {
  if (NAMES && Date.now() - NAMES_AT < 5 * 60 * 1000) return NAMES;
  const [owner, name] = String(env.REPO).split("/");
  const r = await fetch(`${GH}/graphql`, {
    method: "POST",
    headers: ghHeaders(env),
    body: JSON.stringify({
      query: `query($o:String!,$n:String!){repository(owner:$o,name:$n){object(expression:"HEAD:results"){... on Tree{entries{name object{... on Blob{text}}}}}}}`,
      variables: { o: owner, n: name },
    }),
  });
  const j = await r.json();
  if (!r.ok || j.errors || !j.data || !j.data.repository) throw new Error("names");
  const entries = (j.data.repository.object && j.data.repository.object.entries) || [];
  const seen = new Map(); // folded name -> {name, n}: the spelling used most often wins
  for (const e of entries) {
    const rec = e.name.endsWith(".json") && e.object && e.object.text ? parseRecord(e.object.text) : null;
    if (!rec || rec.uni === "lisbon") continue;
    const nm = rec.name.replace(/\s+/g, " ").trim();
    if (!/\p{L}/u.test(nm) || /^(https?:\/\/|www\.)/i.test(nm)) continue;
    const k = foldName(nm), cur = seen.get(k) || { counts: new Map() };
    cur.counts.set(nm, (cur.counts.get(nm) || 0) + 1); seen.set(k, cur);
  }
  NAMES = [...seen.entries()].map(([key, v]) => ({ key, name: [...v.counts.entries()].sort((a, b2) => b2[1] - a[1])[0][0] }))
    .sort((a, b2) => a.key.localeCompare(b2.key));
  NAMES_AT = Date.now();
  return NAMES;
}
// Names whose words start with every typed word (one letter is enough), at most 8.
async function names(b, env) {
  const q = foldName(b.q).slice(0, 60), words = q.split(" ").filter(Boolean);
  if (!words.length || !env.GITHUB_TOKEN || !String(env.REPO).includes("/")) return json({ ok: true, list: [] });
  const list = await knownNames(env);
  const hit = list.filter(x => { const nw = x.key.split(" "); return words.every(w => nw.some(n => n.startsWith(w))); });
  return json({ ok: true, list: hit.slice(0, 8).map(x => x.name) });
}

async function classResults(b, env) {
  if (!env.TEACHER_CODE) return json({ ok: false, error: "code", detail: "TEACHER_CODE not set" }, 403);
  if (b.code !== env.TEACHER_CODE) return json({ ok: false, error: "code" }, 403);
  if (!env.GITHUB_TOKEN || !env.REPO || !String(env.REPO).includes("/")) return json({ ok: false, error: "setup" }, 500);
  const [owner, name] = String(env.REPO).split("/");
  const headers = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "quizzes-machine-worker",
  };
  let records = null, truncated = false;
  try {
    const r = await fetch(`${GH}/graphql`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: `query($o:String!,$n:String!){repository(owner:$o,name:$n){object(expression:"HEAD:results"){... on Tree{entries{name object{... on Blob{text}}}}}}}`,
        variables: { o: owner, n: name },
      }),
    });
    const j = await r.json();
    if (r.ok && !j.errors && j.data && j.data.repository) {
      const entries = (j.data.repository.object && j.data.repository.object.entries) || []; // no folder yet = no results
      records = entries.filter((e) => e.name.endsWith(".json") && e.object && e.object.text).map((e) => parseRecord(e.object.text));
    }
  } catch { /* REST below */ }
  if (!records) {
    const list = await fetch(`${GH}/repos/${env.REPO}/contents/results`, { headers });
    if (list.status === 404) records = [];
    else if (!list.ok) return json({ ok: false, error: "github" }, 502);
    else {
      const files = (await list.json()).filter((f) => f.type === "file" && f.name.endsWith(".json"));
      truncated = files.length > RES_FALLBACK_MAX;
      records = await Promise.all(files.slice(0, RES_FALLBACK_MAX).map(async (f) => {
        try {
          const r = await fetch(`${GH}/repos/${env.REPO}/contents/${f.path}`, { headers: { ...headers, Accept: "application/vnd.github.raw+json" } });
          return r.ok ? parseRecord(await r.text()) : null;
        } catch { return null; }
      }));
    }
  }
  records = records.filter(Boolean).sort((a, b2) => a.date.localeCompare(b2.date));
  let lab = null;
  try { lab = (await labIndex(env)).data; } catch { /* list stays without lab submissions */ }
  return json({ ok: true, n: records.length, truncated, records, lab });
}

// Settings as pasted in the dashboard, minus stray spaces/newlines (a newline in the token makes fetch throw)
// and with REPO also accepted as a full github.com URL.
function cleanEnv(env) {
  const s = (v) => String(v || "").trim();
  return {
    AI: env.AI,
    CLASS_CODE: s(env.CLASS_CODE),
    GITHUB_TOKEN: s(env.GITHUB_TOKEN),
    REPO: s(env.REPO).replace(/^https?:\/\/github\.com\//i, "").replace(/(\.git)?\/*$/, ""),
    TEACHER_CODE: s(env.TEACHER_CODE),
  };
}

export default {
  async fetch(req, env) {
    // Never let an exception escape: Cloudflare's error page has no CORS headers, so the quiz page
    // would only see "Network error". Answer with the reason instead.
    try {
      return await handle(req, cleanEnv(env));
    } catch (e) {
      return json({ ok: false, error: "exception", detail: String((e && e.message) || e).slice(0, 200) }, 500);
    }
  },
};

async function handle(req, env) {
  // CORS preflight: a 204 must have no body (new Response("null", {status: 204}) throws)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);

  // LAB upload: metadata in the query string, the PDF (base64) as the raw body, streamed to GitHub
  const url = new URL(req.url);
  if (url.searchParams.get("action") === "labsubmit") return labSubmit(req, url, env);

  let b;
  try {
    b = await req.json();
  } catch {
    return json({ ok: false, error: "bad json" }, 400);
  }
  if (b && b.action === "translate") return translate(b, env);
  if (b && b.action === "results") return classResults(b, env);
  if (b && b.action === "grade") return grade(b, env);
  if (b && b.action === "gradewho") return gradeWho(b, env);
  if (b && b.action === "gradesput") {
    if (!env.TEACHER_CODE) return json({ ok: false, error: "code", detail: "TEACHER_CODE not set" }, 403);
    if (b.code !== env.TEACHER_CODE) return json({ ok: false, error: "code" }, 403);
    return gradesPut(b, env);
  }
  if (b && b.action === "names") return names(b, env);
  if (b && b.action === "tries") return tries(b, env);
  if (b && b.action === "labstatus") return labStatus(b, env);
  if (b && (b.action === "labopen" || b.action === "labfile" || b.action === "labpoints")) {
    if (!env.TEACHER_CODE) return json({ ok: false, error: "code", detail: "TEACHER_CODE not set" }, 403);
    if (b.code !== env.TEACHER_CODE) return json({ ok: false, error: "code" }, 403);
    return b.action === "labopen" ? labOpen(b, env) : b.action === "labpoints" ? labPoints(b, env) : labFile(b, env);
  }
  if (b && (b.action === "trashresult" || b.action === "restore" || b.action === "purgetrash" || b.action === "listtrash" || b.action === "delresult")) {
    if (!env.TEACHER_CODE) return json({ ok: false, error: "code", detail: "TEACHER_CODE not set" }, 403);
    if (b.code !== env.TEACHER_CODE) return json({ ok: false, error: "code" }, 403);
    if (b.action === "listtrash") return listTrash(b, env);
    if (b.action === "purgetrash") return delResult(b, env, "trash");
    if (b.action === "delresult") return delResult(b, env, "results");
    return moveResult(b, env, b.action === "restore" ? "trash" : "results", b.action === "restore" ? "results" : "trash");
  }
  const CODES = String(env.CLASS_CODE || "").split(",").map(s => s.trim()).filter(Boolean);
  if (!CODES.length || !CODES.includes(b.code)) {
    return json({ ok: false, error: "code" }, 403);
  }
  const { id, name, klass, lesson, n, score, pct, secs, detail, date } = b;
  if (
    typeof id !== "string" || !ID_RE.test(id) ||
    !Number.isInteger(n) || n < 1 || n > 200 ||
    !Number.isInteger(score) || score < 0 || score > n ||
    typeof pct !== "number" || pct < 0 || pct > 100 ||
    (secs !== undefined && (!Number.isInteger(secs) || secs < 0))
  ) {
    return json({ ok: false, error: "shape" }, 400);
  }

  const record = {
    id,
    date: typeof date === "string" ? date.slice(0, 32) : new Date().toISOString(),
    class: b.code,
    name: String(name || "").slice(0, 60),
    group: String(klass || "").slice(0, 60),
    bank: String(lesson || "").slice(0, 80),
    n, score, pct, secs: secs || 0,
    detail: String(detail || "").slice(0, 2000),
    uni: b.uni === "lisbon" || b.uni === "warsaw" ? b.uni : "",
  };
  if (!env.GITHUB_TOKEN || !env.REPO.includes("/")) return json({ ok: false, error: "setup" }, 500);
  // Two attempts per student and lecture: the second replaces the first (moved to trash/).
  const lk = String(b.lk || ""), key = whoKey(record.name);
  let tr = null, old = [];
  if (key && LK_RE.test(lk)) {
    try { tr = await triesGet(env, key, lk); } catch { tr = null; }
    if (tr && !tr.ids.includes(id)) {
      if (tr.ids.length >= MAX_TRIES) return json({ ok: false, error: "tries", used: tr.ids.length, max: MAX_TRIES }, 403);
      old = tr.ids.slice();
    }
    if (tr) record.try = (tr.ids.includes(id) ? tr.ids.indexOf(id) : tr.ids.length) + 1;
  }
  const path = `results/${id}.json`;
  const headers = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "quizzes-machine-worker",
  };
  // Fetch existing sha so re-sends of the same attempt update instead of failing.
  let sha;
  try {
    const get = await fetch(`${GH}/repos/${env.REPO}/contents/${path}`, { headers });
    if (get.status === 200) sha = (await get.json()).sha;
  } catch { /* create path */ }

  const put = await fetch(`${GH}/repos/${env.REPO}/contents/${path}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      message: `result ${id} — ${record.name} ${record.score}/${record.n}`,
      content: b64encode(JSON.stringify(record, null, 2)),
      ...(sha ? { sha } : {}),
    }),
  });
  // GitHub's status tells the teacher what to fix: 401 token, 403 permission, 404 repo name/access
  if (!put.ok) return json({ ok: false, error: "github", detail: String(put.status) }, 502);
  if (tr && !tr.ids.includes(id)) {
    await triesPut(env, key, lk, tr.ids.concat(id), tr.sha).catch(() => {});
    for (const o of old) await moveResult({ id: o }, env, "results", "trash").catch(() => {}); // replaced attempt
  }
  return json({ ok: true, id, try: record.try });
}

// Teacher: delete one attempt file permanently (results/ or trash/). Gated by TEACHER_CODE above.
async function delResult(b, env, dir){
  const id = String(b.id || "");
  if (!ID_RE.test(id)) return json({ ok: false, error: "shape" }, 400);
  const path = `${dir || "results"}/${id}.json`;
  const headers = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "ec-ee-machine-worker",
  };
  let sha;
  try {
    const get = await fetch(`${GH}/repos/${env.REPO}/contents/${path}`, { headers });
    if (get.status === 404) return json({ ok: false, error: "gone" }, 404);
    if (!get.ok) return json({ ok: false, error: "github", detail: String(get.status) }, 502);
    sha = (await get.json()).sha;
  } catch { return json({ ok: false, error: "github" }, 502); }
  const del = await fetch(`${GH}/repos/${env.REPO}/contents/${path}`, {
    method: "DELETE",
    headers,
    body: JSON.stringify({ message: `delete mistaken result ${id}`, sha }),
  });
  if (!del.ok) return json({ ok: false, error: "github", detail: String(del.status) }, 502);
  return json({ ok: true, id });
}

// Teacher: move an attempt between results/ and trash/ (PUT to the new path, then DELETE the old one).
// Attempts per student and lecture: tries/<name>-<lecture>.json = {"ids":[...]} (Warsaw has no
// student numbers, so the key is the name as typed, without accents, case or spacing).
// A student has MAX_TRIES attempts per lecture; a new attempt replaces the previous one,
// which is moved to trash/ (recoverable). To give a student one more attempt, delete their tries file.
const MAX_TRIES = 2;
const LK_RE = /^(aula\d{1,2}|exam)$/;
const whoKey = nm => foldName(nm).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
async function triesGet(env, key, lk) {
  const r = await fetch(`${GH}/repos/${env.REPO}/contents/tries/${key}-${lk}.json`, { headers: ghHeaders(env) });
  if (r.status === 404) return { ids: [] };
  if (!r.ok) throw new Error("tries " + r.status);
  const j = await r.json();
  let d = {}; try { d = JSON.parse(b64decode(j.content)); } catch {}
  return { ids: Array.isArray(d.ids) ? d.ids.filter(x => ID_RE.test(String(x))) : [], sha: j.sha };
}
async function triesPut(env, key, lk, ids, sha) {
  const r = await fetch(`${GH}/repos/${env.REPO}/contents/tries/${key}-${lk}.json`, {
    method: "PUT", headers: ghHeaders(env),
    body: JSON.stringify({ message: `tries ${key} ${lk} ${ids.length}`, content: b64encode(JSON.stringify({ ids }, null, 2)), ...(sha ? { sha } : {}) }),
  });
  return r.ok;
}
// Student page: how many attempts of this lecture are used (asked before Proceed).
async function tries(b, env) {
  const key = whoKey(b.name), lk = String(b.lk || "");
  if (!key || !LK_RE.test(lk)) return json({ ok: false, error: "shape" }, 400);
  const t = await triesGet(env, key, lk);
  return json({ ok: true, used: t.ids.length, max: MAX_TRIES });
}
async function moveResult(b, env, from, to){
  const id = String(b.id || "");
  if (!ID_RE.test(id)) return json({ ok: false, error: "shape" }, 400);
  const headers = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "ec-ee-machine-worker",
  };
  let content, sha;
  try {
    const get = await fetch(`${GH}/repos/${env.REPO}/contents/${from}/${id}.json`, { headers });
    if (get.status === 404) return json({ ok: false, error: "gone" }, 404);
    if (!get.ok) return json({ ok: false, error: "github", detail: String(get.status) }, 502);
    const j = await get.json();
    content = j.content; // base64: re-PUT as-is
    sha = j.sha;
  } catch (e) {
    return json({ ok: false, error: "net", detail: String(e && e.message || e) }, 502);
  }
  // destination may already exist (restore after a partial move): reuse its sha
  let toSha;
  try {
    const dg = await fetch(`${GH}/repos/${env.REPO}/contents/${to}/${id}.json`, { headers });
    if (dg.ok) toSha = (await dg.json()).sha;
  } catch {}
  try {
    const put = await fetch(`${GH}/repos/${env.REPO}/contents/${to}/${id}.json`, {
      method: "PUT", headers,
      body: JSON.stringify({ message: `ec-ee-machine: move ${id} ${from}->${to}`, content, ...(toSha ? { sha: toSha } : {}) }),
    });
    if (!put.ok) return json({ ok: false, error: "github", detail: String(put.status) }, 502);
  } catch (e) {
    return json({ ok: false, error: "net", detail: String(e && e.message || e) }, 502);
  }
  try {
    const del = await fetch(`${GH}/repos/${env.REPO}/contents/${from}/${id}.json`, {
      method: "DELETE", headers,
      body: JSON.stringify({ message: `ec-ee-machine: move ${id} ${from}->${to} (remove)`, sha }),
    });
    if (!del.ok) return json({ ok: false, error: "github", detail: String(del.status) }, 502);
  } catch (e) {
    return json({ ok: false, error: "net", detail: String(e && e.message || e) }, 502);
  }
  return json({ ok: true, id });
}

// Teacher: list trashed attempts (trash/*.json), newest first.
async function listTrash(b, env){
  const headers = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "ec-ee-machine-worker",
  };
  try {
    const get = await fetch(`${GH}/repos/${env.REPO}/contents/trash`, { headers });
    if (get.status === 404) return json({ ok: true, records: [] });
    if (!get.ok) return json({ ok: false, error: "github", detail: String(get.status) }, 502);
    const entries = await get.json();
    if (!Array.isArray(entries)) return json({ ok: true, records: [] });
    const records = [];
    for (const e of entries) {
      if (!e.name || !e.name.endsWith(".json")) continue;
      try {
        const raw = await fetch(`${GH}/repos/${env.REPO}/contents/trash/${e.name}`, {
          headers: { ...headers, Accept: "application/vnd.github.raw+json" },
        });
        if (!raw.ok) continue;
        records.push(await raw.json());
      } catch {}
    }
    records.sort((a, b2) => String(b2.at || "").localeCompare(String(a.at || "")));
    return json({ ok: true, records });
  } catch (e) {
    return json({ ok: false, error: "net", detail: String(e && e.message || e) }, 502);
  }
}

// ---------- LAB submissions: 5 per lab group, a PDF (≤ 10 MB) or a link ----------
// lab/index.json {"open":[1,3], "subs":{"engineers-C-s2":{name,date,kind:"pdf"|"link",file,size,link}},
//                 "pts":{"engineers-C-s2":3.5}}   (points: teacher only, never in labstatus)
// lab/files/engineers-C-s2.pdf  (replaced on a new submission; git history keeps the earlier ones)
const LAB_N = 5;
const LAB_MAX = 10 * 1024 * 1024; // PDF bytes
const LAB_MAX_B64 = Math.ceil(LAB_MAX / 3) * 4;
const LAB_PTS_MAX = 5; // points per group and item, 0–5
const LAB_PTS_N = 6; // graded items: the 5 submissions (Context, Archetype, Envelope, EPC, L&A) + Presentation
const TRACKS = ["architects", "engineers"];
const labSlot = (track, g, k) => {
  k = Number(k);
  return TRACKS.includes(track) && /^[A-Z]$/.test(String(g)) && Number.isInteger(k) && k >= 1 && k <= LAB_N
    ? { track, g, k, key: `${track}-${g}-s${k}` } : null;
};
const labReady = (env) => env.GITHUB_TOKEN && String(env.REPO).includes("/");

async function labIndex(env) { // {data, sha}; no file yet = nothing open, nothing submitted
  const r = await fetch(`${GH}/repos/${env.REPO}/contents/lab/index.json`, { headers: ghHeaders(env) });
  if (r.status === 404) return { data: { open: [], subs: {}, pts: {} }, sha: undefined };
  if (!r.ok) throw new Error(`github ${r.status}`);
  const j = await r.json();
  let d = {};
  try { d = JSON.parse(b64decode(j.content)); } catch { /* start clean */ }
  const open = (Array.isArray(d.open) ? d.open : []).map(Number).filter((k) => Number.isInteger(k) && k >= 1 && k <= LAB_N);
  const pts = {}; // kept on every rewrite of the index (submissions, open/close)
  for (const [k, v] of Object.entries(d.pts && typeof d.pts === "object" ? d.pts : {})) {
    if (/^(architects|engineers)-[A-Z]-s[1-9]$/.test(k) && typeof v === "number" && v >= 0 && v <= LAB_PTS_MAX) pts[k] = v;
  }
  return { data: { open: [...new Set(open)].sort(), subs: d.subs && typeof d.subs === "object" ? d.subs : {}, pts }, sha: j.sha };
}

// Read-modify-write of the index; retried when another submission changed it in between (409/422).
async function labIndexUpdate(env, message, mutate) {
  for (let i = 0; i < 4; i++) {
    const { data, sha } = await labIndex(env);
    mutate(data);
    const put = await fetch(`${GH}/repos/${env.REPO}/contents/lab/index.json`, {
      method: "PUT",
      headers: ghHeaders(env),
      body: JSON.stringify({ message, content: b64encode(JSON.stringify(data, null, 1)), ...(sha ? { sha } : {}) }),
    });
    if (put.ok) return data;
    if (put.status !== 409 && put.status !== 422) throw new Error(`github ${put.status}`);
  }
  throw new Error("github busy");
}

async function labSubmit(req, url, env) {
  if (!labReady(env)) return json({ ok: false, error: "setup" }, 500);
  const q = (k) => String(url.searchParams.get(k) || "").trim();
  const slot = labSlot(q("track"), q("g"), q("k"));
  const name = q("name").replace(/\s+/g, " ").slice(0, 80); // optional: the page no longer asks for it
  if (!slot) return json({ ok: false, error: "shape" }, 400);
  const isLink = q("kind") === "link";
  const link = q("link").slice(0, 500);
  if (isLink && !/^https:\/\/[^\s"<>]+$/i.test(link)) return json({ ok: false, error: "link" }, 400);
  const len = Number(req.headers.get("content-length") || 0);
  if (!isLink && !(len > 0)) return json({ ok: false, error: "empty" }, 400);
  if (!isLink && len > LAB_MAX_B64) return json({ ok: false, error: "too large" }, 413);

  const { data } = await labIndex(env);
  if (!data.open.includes(slot.k)) return json({ ok: false, error: "closed" }, 403);
  const date = new Date().toISOString();
  let entry;
  if (isLink) {
    entry = { name, date, kind: "link", link };
  } else {
    const file = (q("file").replace(/[^\w .()-]+/g, "_").slice(0, 100) || "submission.pdf");
    const path = `lab/files/${slot.key}.pdf`;
    let sha; // replacing needs the current blob sha: the folder listing has it whatever the file size
    const dir = await fetch(`${GH}/repos/${env.REPO}/contents/lab/files`, { headers: ghHeaders(env) });
    if (dir.ok) sha = ((await dir.json()).find((f) => f.path === path) || {}).sha;
    const put = await putBase64Stream(env, path, `lab ${slot.key}${name ? ` — ${name}` : ""}`, req, len, sha);
    if (put.error) return json({ ok: false, error: put.error }, 400);
    if (!put.res.ok) return json({ ok: false, error: "github", detail: String(put.res.status) }, 502);
    entry = { name, date, kind: "pdf", file, size: Math.floor(len * 3 / 4) };
  }
  await labIndexUpdate(env, `lab ${slot.key} ${entry.kind}${name ? ` — ${name}` : ""}`, (d) => { d.subs[slot.key] = entry; });
  return json({ ok: true, key: slot.key, date, kind: entry.kind });
}

// The body (base64 text) goes to GitHub as it arrives: wrapped in the JSON that the contents API
// expects, without being buffered or parsed here (Workers free plan: 10 ms CPU per request).
async function putBase64Stream(env, path, message, req, len, sha) {
  const enc = new TextEncoder();
  const head = enc.encode(`{"message":${JSON.stringify(message)},${sha ? `"sha":"${sha}",` : ""}"content":"`);
  const tail = enc.encode(`"}`);
  const reader = req.body.getReader();
  const first = await reader.read(); // "%PDF-" in base64 starts with "JVBER"
  if (first.done || !new TextDecoder().decode(first.value.slice(0, 5)).startsWith("JVBER")) {
    reader.cancel().catch(() => {});
    return { error: "not pdf" };
  }
  const target = `${GH}/repos/${env.REPO}/contents/${path}`;
  if (typeof FixedLengthStream === "function") { // Cloudflare: streamed with a known Content-Length
    const { readable, writable } = new FixedLengthStream(head.length + len + tail.length);
    const pump = (async () => {
      const w = writable.getWriter();
      await w.write(head);
      await w.write(first.value);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await w.write(value);
      }
      await w.write(tail);
      await w.close();
    })();
    const res = await fetch(target, { method: "PUT", headers: ghHeaders(env), body: readable });
    await pump.catch(() => {});
    return { res };
  }
  const parts = [head, first.value]; // other runtimes (tests): buffer the chunks
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  parts.push(tail);
  return { res: await fetch(target, { method: "PUT", headers: ghHeaders(env), body: new Blob(parts) }) };
}

// Students: open submissions and what their group handed in.
async function labStatus(b, env) {
  if (!labReady(env)) return json({ ok: false, error: "setup" }, 500);
  const { data } = await labIndex(env);
  const subs = {};
  for (let k = 1; k <= LAB_N; k++) {
    const slot = labSlot(b.track, b.g, k);
    const e = slot && data.subs[slot.key];
    if (e) subs[k] = { date: e.date, kind: e.kind, file: e.file, size: e.size, link: e.link };
  }
  return json({ ok: true, open: data.open, subs });
}

// Teacher: open or close one submission for every group.
async function labOpen(b, env) {
  if (!labReady(env)) return json({ ok: false, error: "setup" }, 500);
  const k = Number(b.k);
  if (!Number.isInteger(k) || k < 1 || k > LAB_N) return json({ ok: false, error: "shape" }, 400);
  const lab = await labIndexUpdate(env, `lab submission ${k} ${b.open ? "opened" : "closed"}`, (d) => {
    d.open = b.open ? [...new Set([...d.open, k])].sort() : d.open.filter((x) => x !== k);
  });
  return json({ ok: true, lab });
}

// Teacher: points (0–5, two decimals at most) for one group and item (1–5 submissions, 6 Presentation); null clears them.
async function labPoints(b, env) {
  if (!labReady(env)) return json({ ok: false, error: "setup" }, 500);
  const k = Number(b.k);
  if (!TRACKS.includes(b.track) || !/^[A-Z]$/.test(String(b.g)) || !Number.isInteger(k) || k < 1 || k > LAB_PTS_N) {
    return json({ ok: false, error: "shape" }, 400);
  }
  const slot = { key: `${b.track}-${b.g}-s${k}` };
  let v = b.points === null || b.points === "" || b.points === undefined ? null : Number(b.points);
  if (v !== null && !(Number.isFinite(v) && v >= 0 && v <= LAB_PTS_MAX)) return json({ ok: false, error: "points" }, 400);
  if (v !== null) v = Math.round(v * 100) / 100;
  const lab = await labIndexUpdate(env, `lab points ${slot.key} ${v === null ? "cleared" : v}`, (d) => {
    if (v === null) delete d.pts[slot.key]; else d.pts[slot.key] = v;
  });
  return json({ ok: true, lab });
}

// Teacher: one submitted PDF, streamed back.
async function labFile(b, env) {
  if (!labReady(env)) return json({ ok: false, error: "setup" }, 500);
  const slot = labSlot(b.track, b.g, b.k);
  if (!slot) return json({ ok: false, error: "shape" }, 400);
  const r = await fetch(`${GH}/repos/${env.REPO}/contents/lab/files/${slot.key}.pdf`, { headers: ghHeaders(env, "application/vnd.github.raw+json") });
  if (!r.ok) return json({ ok: false, error: r.status === 404 ? "no file" : "github", detail: String(r.status) }, r.status === 404 ? 404 : 502);
  return new Response(r.body, { status: 200, headers: { ...CORS, "Content-Type": "application/pdf" } });
}

/* ---------- final grades (private repo grades/grades.json) ---------- */
// {"scale":"2-5","students":[{"num":"…","name":"…","theory":…,"practical":…,"final"?:…}]}
// A student sees only their own row, and only when the name AND the student number match.
// Final = 50% theory + 50% practical, unless the sheet gives "final".
let GRADES = null, GRADES_AT = 0;
async function gradesFile(env) {
  if (GRADES && Date.now() - GRADES_AT < 2 * 60 * 1000) return GRADES;
  const r = await fetch(`${GH}/repos/${env.REPO}/contents/grades/grades.json`, { headers: ghHeaders(env, "application/vnd.github.raw+json") });
  if (r.status === 404) { GRADES = { none: true }; GRADES_AT = Date.now(); return GRADES; }
  if (!r.ok) throw new Error("grades " + r.status);
  GRADES = await r.json(); GRADES_AT = Date.now();
  return GRADES;
}
const gNum = v => (v === null || v === undefined || v === "" || !Number.isFinite(Number(String(v).replace(",", ".")))) ? null : Number(String(v).replace(",", "."));
async function grade(b, env) {
  const num = String(b.num || "").replace(/\D/g, "").slice(0, 20);
  const words = foldName(b.name).replace(/[^a-z\s'-]/g, " ").split(" ").filter(Boolean);
  if (!env.GITHUB_TOKEN || !String(env.REPO).includes("/")) return json({ ok: false, error: "setup" }, 500);
  const g = await gradesFile(env);
  if (g.none || !Array.isArray(g.students) || !g.students.length) return json({ ok: false, error: "none" });
  const digits = x => String(x.num || "").replace(/\D/g, "");
  if (words.length < 2 || (!num && g.students.every(digits))) return json({ ok: false, error: "shape" }, 400);
  // a row with a student number needs that number and every typed word as a whole word of the official name;
  // a row without a number (no student number on file) needs the full official name, as picked from the list
  const s = g.students.find(x => digits(x) ? digits(x) === num && words.every(w => foldName(x.name).split(" ").includes(w))
    : foldName(x.name) === words.join(" "));
  if (!s) return json({ ok: false, error: "nomatch" });
  const wt = g.weights && gNum(g.weights.theory) !== null && gNum(g.weights.practical) !== null
    ? { theory: gNum(g.weights.theory), practical: gNum(g.weights.practical) } : { theory: 0.5, practical: 0.5 };
  const T = gNum(s.theory), P = gNum(s.practical), F = gNum(s.final);
  const final = F !== null ? F : (T !== null && P !== null ? Math.round((wt.theory * T + wt.practical * P) * 100) / 100 : null);
  const tests = (Array.isArray(s.tests) ? s.tests : []).slice(0, 40).map(t => ({ label: String((t && t.label) || "").slice(0, 80), value: gNum(t && t.value) })).filter(t => t.label);
  const lb = g.labels && typeof g.labels === "object" ? { theory: String(g.labels.theory || "").slice(0, 40), practical: String(g.labels.practical || "").slice(0, 40) } : null;
  return json({ ok: true, num: digits(s), name: String(s.name), theory: T, practical: P, final, scale: String(g.scale || "2-5"), weights: wt, labels: lb, tests });
}

// Teacher: replace grades/grades.json with the rows of an uploaded sheet (checked here too).
async function gradesPut(b, env) {
  if (!env.GITHUB_TOKEN || !String(env.REPO).includes("/")) return json({ ok: false, error: "setup" }, 500);
  const rows = Array.isArray(b.students) ? b.students : [];
  if (!rows.length || rows.length > 600) return json({ ok: false, error: "rows" }, 400);
  const inScale = v => v === null || (v >= 2 && v <= 5);
  const students = [], bad = [];
  rows.forEach((x, i) => {
    const num = String((x && x.num) || "").replace(/\D/g, "").slice(0, 20), name = String((x && x.name) || "").replace(/\s+/g, " ").trim().slice(0, 100);
    const theory = gNum(x && x.theory), practical = gNum(x && x.practical), fin = gNum(x && x.final);
    if (!num || name.split(" ").length < 2 || !inScale(theory) || !inScale(practical) || !inScale(fin)) { bad.push(i + 1); return; }
    const row = { num, name, theory, practical }; if (fin !== null) row.final = fin;
    students.push(row);
  });
  if (bad.length) return json({ ok: false, error: "bad rows", detail: bad.slice(0, 20).join(", ") }, 400);
  const path = `${GH}/repos/${env.REPO}/contents/grades/grades.json`;
  let sha;
  const cur = await fetch(path, { headers: ghHeaders(env) });
  if (cur.ok) sha = (await cur.json()).sha;
  const body = JSON.stringify({ scale: "2-5", published: new Date().toISOString(), students }, null, 1);
  const put = await fetch(path, { method: "PUT", headers: ghHeaders(env),
    body: JSON.stringify({ message: `grades: ${students.length} students published`, content: b64encode(body), ...(sha ? { sha } : {}) }) });
  if (!put.ok) return json({ ok: false, error: "github", detail: String(put.status) }, 502);
  GRADES = null; // the next lookup reads the new sheet
  return json({ ok: true, n: students.length });
}

// Students who already answered quizzes: distinct people from the stored attempts (the number when the attempt
// has one, else the name), with the spelling used most often. Cached 5 minutes.
let ATT = null, ATT_AT = 0;
async function attemptStudents(env) {
  if (ATT && Date.now() - ATT_AT < 5 * 60 * 1000) return ATT;
  const [owner, name] = String(env.REPO).split("/");
  const r = await fetch(`${GH}/graphql`, { method: "POST", headers: ghHeaders(env), body: JSON.stringify({
    query: `query($o:String!,$n:String!){repository(owner:$o,name:$n){object(expression:"HEAD:results"){... on Tree{entries{name object{... on Blob{text}}}}}}}`,
    variables: { o: owner, n: name } }) });
  const j = await r.json();
  if (!r.ok || j.errors || !j.data || !j.data.repository) throw new Error("attempts");
  const entries = (j.data.repository.object && j.data.repository.object.entries) || [];
  const people = new Map(); // key -> {num, counts: Map(name -> n)}
  for (const e of entries) {
    let o; try { o = e.name.endsWith(".json") && e.object && e.object.text ? JSON.parse(e.object.text) : null; } catch { o = null; }
    if (!o) continue;
    const nm = String(o.name || "").replace(/\s+/g, " ").trim(), num = String(o.num || "").replace(/\D/g, "");
    if (nm.split(" ").length < 2 || !/\p{L}/u.test(nm) || /^(https?:\/\/|www\.)/i.test(nm) || o.num === "teacher") continue;
    const key = num || foldName(nm), cur = people.get(key) || { num, counts: new Map() };
    cur.counts.set(nm, (cur.counts.get(nm) || 0) + 1); people.set(key, cur);
  }
  ATT = [...people.values()].map(v => ({ num: v.num, name: [...v.counts.entries()].sort((a, b) => b[1] - a[1])[0][0] }))
    .sort((a, b) => foldName(a.name).localeCompare(foldName(b.name)));
  // a name without number that is only the beginning of a fuller one ("Bartosz J" next to "Bartosz Jesionkowski") is dropped
  const keys = ATT.map(x => foldName(x.name));
  ATT = ATT.filter((x, i) => x.num || !keys.some((k, j) => j !== i && k.length > keys[i].length && k.startsWith(keys[i])));
  ATT_AT = Date.now();
  return ATT;
}

// Name suggestions for "My final grade": names and numbers from the published sheet;
// every typed word must start a word of the name (one letter is enough), or digits start the number. At most 8.
async function gradeWho(b, env) {
  const q = foldName(b.q).slice(0, 60), words = q.split(" ").filter(Boolean);
  if (!words.length || !env.GITHUB_TOKEN || !String(env.REPO).includes("/")) return json({ ok: true, list: [] });
  const g = await gradesFile(env);
  let list = [];
  if (!g.none && Array.isArray(g.students) && g.students.length) list = g.students.map(x => ({ num: String(x.num), name: String(x.name) }));
  else { try { list = await attemptStudents(env); } catch { list = []; } } // before any sheet: the students who answered quizzes
  const hit = /^\d+$/.test(q) ? list.filter(x => x.num.startsWith(q))
    : list.filter(x => { const nw = foldName(x.name).split(" "); return words.every(w => nw.some(n => n.startsWith(w))); });
  hit.sort((a, b2) => foldName(a.name).localeCompare(foldName(b2.name)));
  return json({ ok: true, list: hit.slice(0, 8) });
}
