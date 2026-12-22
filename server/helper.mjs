/**
 * Lazy Music — локальный помощник GM.
 *
 * Качает аудиодорожки YouTube (yt-dlp) в Data/lazy-music-cache. Сами файлы
 * игрокам раздаёт Foundry — по обычному адресу lazy-music-cache/…, поэтому
 * игрокам не нужны ни порт, ни настройки: они качают с того же адреса, по
 * которому уже подключены к Foundry.
 *
 * Слушает только 127.0.0.1:8766 — снаружи помощник недоступен, к нему
 * обращается лишь модуль на клиенте GM.
 *
 * Запускается вместе с Foundry (ярлык «Foundry VTT (with music)») и сам
 * завершается через ~2 минуты после закрытия Foundry.
 *
 * Работает из копии в %LOCALAPPDATA%\lazy-music\helper, а не из папки модуля
 * (с 2.12.0): обновляя модуль, Foundry удаляет его папку целиком, и
 * запущенный оттуда deno.exe её держал — обновление обрывалось на середине,
 * и модуль оставался полуудалённым. По той же причине кэш лежит вне модуля:
 * иначе каждое обновление стирало скачанное. Копию делает ярлык (common.vbs).
 *
 * Запуск вручную:   bin\deno.exe run -A helper.mjs [--module <папка модуля>]
 * Без --module папкой модуля считается родительская (запуск прямо из server/).
 * Флаг --stay — не следить за процессом Foundry (для отладки).
 *
 * API:
 *   GET /api/ping                  → { ok: true, v: "2.19.0", module: "…" }
 *   POST /api/quit                 → { bye: true }   (место нужно помощнику новее, с 2.19.0)
 *   GET /api/yt/ensure?id=<vid>[&a=<исполнитель>&t=<название>]
 *                                  → { ready: true, url: "lazy-music-cache/<vid>.m4a" }
 *        YouTube просит подтвердить, что не бот, — копия с SoundCloud (с 2.15.0):
 *                                  → { ready: true, url: "…/<vid>.sc.m4a", sc: true }
 *   GET /api/yt/prefetch?id=<vid>[&a=…&t=…]  → { started: true }   (скачивание в фоне)
 *        n=<своё название> — для имени файла; nosc=1 — без копии с SoundCloud
 *        dpi=1 / dpi=0 — обход замедления YouTube вкл./выкл. (dpi.mjs, с 2.18.0)
 *   GET /api/cache/status          → { files: n, bytes: n }
 *   POST /api/cache/names {id: {a, t}} → { urls: {id: url} }   (переименовать файлы)
 *   POST /api/cache/keep  [id, …]  → { kept: n }   (плейлисты целиком — не стирать)
 *   POST /api/edits {id: ключ}     → { urls: {"id~ключ": url} }
 *        (треки с правками из «Мастерской» приложения на ПК: новое забрать, лишнее стереть)
 *   POST /api/cache/clear          → { cleared: n, freed: bytes }
 *   POST /api/cache/open           → { opened: true }    (открывает cache/ в Проводнике)
 *   GET  /api/ytdlp/version       → { version, ageDays }
 *   POST /api/ytdlp/update        → { updated, from, to }
 *   GET  /api/probe?u=<url>&u=…&n=<на адрес>  → { rows: [{ id, title, uploader, source }] }
 *        (лента без скачивания: микс RD<id>, ytsearch1:… — для радио, с 2.13.0)
 *   GET  /api/deezer?path=/artist/…  → ответ api.deezer.com как есть (у него нет CORS)
 */

const HERE  = import.meta.dirname;            // %LOCALAPPDATA%\lazy-music\helper или …\server
const BIN   = `${HERE}\\bin`;
const LOG   = `${HERE}\\helper.log`;
const YTDLP = `${BIN}\\yt-dlp.exe`;

function argValue(name) {
  const i = Deno.args.indexOf(name);
  return i >= 0 ? Deno.args[i + 1] ?? null : null;
}

// Для самопроверки: --port и --hub, чтобы не задеть работающие
const PORT      = Number(argValue('--port')) || 8766;
/** Приложение Lazy Music на этом же компьютере. */
const HUB       = argValue('--hub') ?? 'http://127.0.0.1:8781';
const MODULE    = argValue('--module') ?? `${HERE}\\..`;   // …\Data\modules\lazy-music
const DATA      = `${MODULE}\\..\\..`;                     // …\Data — её раздаёт Foundry
const CACHE_URL = 'lazy-music-cache';
const CACHE     = `${DATA}\\${CACHE_URL}`;
/** Кэш до 2.12.0 — внутри модуля; при старте переезжает в CACHE. */
const OLD_CACHE = `${MODULE}\\cache`;

const real = p => { try { return Deno.realPathSync(p); } catch { return p; } };
/** Чей это помощник: версия и папка модуля, с которыми он запущен. */
const ME = { v: '', module: real(MODULE) };
try { ME.v = JSON.parse(Deno.readTextFileSync(`${MODULE}\\module.json`)).version ?? ''; } catch {}

const CACHE_LIMIT_BYTES = 1.5 * 1024 ** 3;    // максимум кэша; старое удаляется
const AUDIO_EXT = new Set(['.m4a', '.webm', '.opus', '.mp3', '.ogg', '.aac']);
const ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

// Где искать cookies.txt (берётся самый свежий из существующих).
// YouTube без cookies часто требует «подтвердите, что вы не бот».
const COOKIE_CANDIDATES = [
  `${Deno.env.get('LOCALAPPDATA')}\\lazy-music\\cookies.txt`,
  'P:\\сайт\\cookies.txt',
];

// ── Лог ──────────────────────────────────────────────────────────────────────

function log(msg) {
  const line = `[${new Date().toLocaleString('ru-RU')}] ${msg}`;
  console.log(line);
  try {
    try { if (Deno.statSync(LOG).size > 256 * 1024) Deno.removeSync(LOG); } catch {}
    Deno.writeTextFileSync(LOG, line + '\n', { append: true });
  } catch {}
}

// ── Кэш ──────────────────────────────────────────────────────────────────────

function cachedFile(id) {
  try {
    for (const e of Deno.readDirSync(CACHE)) {
      if (e.isFile && audioName(e.name) && idOf(stemOf(e.name)) === id) return e.name;
    }
  } catch {}
  return null;
}

// Имя файла — «Исполнитель — Название [код ролика].m4a» (с 2.16.0): в папке
// видно, что это за трек, а находится он по коду. Старое имя — голый код —
// читается тоже, так трек и качается. Правило то же, что у приложения на ПК
// (cache.rs): оно читает этот кэш. Менять вместе, и cache.mjs тоже.

/** Адрес файла — в том же виде, в каком его отдаёт обзор файлов Foundry. */
const urlOf = file => `${CACHE_URL}/${encodeURIComponent(file)}`;
const stemOf = name => name.slice(0, name.lastIndexOf('.'));
const audioName = name => name.lastIndexOf('.') > 0 && AUDIO_EXT.has(name.slice(name.lastIndexOf('.')).toLowerCase());

function idOf(stem) {
  if (ID_RE.test(stem)) return stem;
  return /^(?:.* )?\[([A-Za-z0-9_-]{11})\]$/.exec(stem)?.[1] ?? null;
}

/** «Название [id].edit-<ключ>» — трек с правками; обычным он не считается. */
function editOf(stem) {
  const m = /\.edit-([a-z0-9]{4,24})$/.exec(stem);
  const id = m && idOf(stem.slice(0, m.index));
  return id ? { id, key: m[1] } : null;
}

/**
 * Привести треки с правками в соответствие: `want` — { id: ключ }. Чего нет —
 * забрать у приложения, прежние правки и отменённые — стереть. Стираем не
 * сразу: у игроков прежний файл может ещё играть.
 */
const EDIT_KEEP_MS = Number(argValue('--edit-keep')) || 20 * 60_000;
let wanted = {};
const leaving = new Set();

function dropEdit(name, { id, key }) {
  if (leaving.has(name)) return;
  leaving.add(name);
  setTimeout(() => {
    leaving.delete(name);
    if (wanted[id] === key) return; // правку вернули
    try { Deno.removeSync(`${CACHE}\\${name}`); } catch {} // занят — при следующей сводке
  }, EDIT_KEEP_MS);
}

async function syncEdits(want) {
  wanted = want;
  const have = new Map();
  try {
    for (const e of [...Deno.readDirSync(CACHE)]) {
      const edit = e.isFile && audioName(e.name) ? editOf(stemOf(e.name)) : null;
      if (!edit) continue;
      if (want[edit.id] === edit.key) have.set(`${edit.id}~${edit.key}`, e.name);
      else dropEdit(e.name, edit);
    }
  } catch {}
  for (const [id, key] of Object.entries(want)) {
    const full = `${id}~${key}`;
    if (have.has(full)) continue;
    try {
      const r = await fetch(`${HUB}/api/edit/${full}`, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) { await r.body?.cancel(); throw new Error(`HTTP ${r.status}`); }
      const plainFile = cachedFile(id);
      const file = `${plainFile ? stemOf(plainFile) : id}.edit-${key}.mp3`;
      await Deno.mkdir(CACHE, { recursive: true });
      await Deno.writeFile(`${CACHE}\\${file}.part`, new Uint8Array(await r.arrayBuffer()));
      Deno.renameSync(`${CACHE}\\${file}.part`, `${CACHE}\\${file}`);
      have.set(full, file);
      log(`🎛️ Трек с правками: ${file}`);
    } catch (e) {
      log(`⛔ ${id}: правку из приложения не забрал: ${e.message ?? e}`);
    }
  }
  return Object.fromEntries([...have].map(([k, file]) => [k, urlOf(file)]));
}

/** Две сводки подряд не качают одно и то же дважды. */
let editsLine = Promise.resolve();

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const plain = s => String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e) => {
  const k = e.toLowerCase();
  if (k[0] !== '#') return ENTITIES[k] ?? whole;
  try { return String.fromCodePoint(k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10)); } catch { return whole; }
});

/** Имя файла без расширения; null — называть не по чему. */
function nameFor(id, artist, title) {
  const t = plain(title).trim();
  if (!t || t === id || id.length !== 11) return null;
  const a = plain(artist).trim().replace(/ - Topic$/, '').trim();
  const full = !a || t.toLowerCase().includes(a.toLowerCase()) ? t : `${a} — ${t}`;
  // Чего не пускает Windows, и % # — их портят адреса
  const clean = full.replace(/[\x00-\x1f\x7f<>:"/\\|?*%#]/g, ' ').replace(/\s+/g, ' ').trim();
  let short = '';
  for (const c of clean) {
    if (short.length + c.length > 120) break;
    short += c;
  }
  short = short.replace(/^[. ]+|[. ]+$/g, '');
  return short ? `${short} [${id}]` : null;
}

/** Файл трека — под его именем. Занят или имя неизвестно — остаётся как был. */
function rename(id, file, artist, title) {
  const stem = nameFor(id, artist, title);
  if (!stem || stem === stemOf(file)) return file;
  const to = stem + file.slice(file.lastIndexOf('.'));
  try {
    Deno.renameSync(`${CACHE}\\${file}`, `${CACHE}\\${to}`);
    return to;
  } catch {
    return file;
  }
}

/** Скачанное до 2.16.0: названия — у открытой службы YouTube, ключа не просит. */
async function nameOld() {
  const bare = [];
  try {
    for (const e of Deno.readDirSync(CACHE)) {
      const stem = stemOf(e.name);
      if (e.isFile && audioName(e.name) && ID_RE.test(stem) && stem.length === 11) bare.push(stem);
    }
  } catch {}
  let done = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let id; (id = bare.shift()); ) {
      try {
        const r = await fetch(`https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${id}`,
          { signal: AbortSignal.timeout(10000) });
        if (!r.ok) { await r.body?.cancel(); continue; }
        const j = await r.json();
        const file = inFlight.has(id) ? null : cachedFile(id);
        if (file && rename(id, file, j.author_name, j.title) !== file) done++;
      } catch {}
    }
  }));
  if (done) log(`🏷️ Под своё имя переехало файлов: ${done}`);
}

// ── Плейлисты, скачанные целиком: их треки чистка не трогает ────────────────

const KEPT = `${CACHE}\\kept.json`;

function kept() {
  try { return new Set(JSON.parse(Deno.readTextFileSync(KEPT))); } catch { return new Set(); }
}

function trimCache() {
  let files = [];
  const keep = kept();
  try {
    for (const e of Deno.readDirSync(CACHE)) {
      if (!e.isFile || e.name === 'kept.json' || keep.has(idOf(stemOf(e.name))) || editOf(stemOf(e.name))) continue;
      const p = `${CACHE}\\${e.name}`;
      const st = Deno.statSync(p);
      files.push({ p, size: st.size, mtime: st.mtime?.getTime() ?? 0 });
    }
  } catch { return; }
  let total = files.reduce((s, f) => s + f.size, 0);
  if (total <= CACHE_LIMIT_BYTES) return;
  files.sort((a, b) => a.mtime - b.mtime);
  for (const f of files) {
    if (total <= CACHE_LIMIT_BYTES) break;
    try { Deno.removeSync(f.p); total -= f.size; log(`🧹 Кэш переполнен, удалил: ${f.p}`); } catch {}
  }
}

function newestCookies() {
  let best = null, bestTime = -1;
  for (const c of COOKIE_CANDIDATES) {
    try {
      const t = Deno.statSync(c).mtime?.getTime() ?? 0;
      if (t > bestTime) { best = c; bestTime = t; }
    } catch {}
  }
  return best;
}

/** Возраст самого свежего cookies.txt в днях; null — файла нет. */
function cookiesAgeDays() {
  const c = newestCookies();
  if (!c) return null;
  try { return Math.floor((Date.now() - (Deno.statSync(c).mtime?.getTime() ?? Date.now())) / 86400000); } catch { return null; }
}

// ── Скачивание (один трек качается один раз, даже при параллельных запросах) ─

const inFlight = new Map();
/** Сверка yt-dlp при старте — до неё не качаем (см. syncYtdlp). */
let ready = Promise.resolve();

/**
 * → { file, sc }. `sc` — копия с SoundCloud: YouTube просит подтвердить, что
 * не бот, а трек нашёлся там (`who` — исполнитель и название для поиска).
 */
function download(id, who = null) {
  let p = inFlight.get(id);
  if (!p) {
    p = _download(id, who).finally(() => inFlight.delete(id));
    inFlight.set(id, p);
  }
  return p;
}

async function _download(id, who) {
  const have = cachedFile(id);
  if (have) return { file: have, sc: false };
  const named = file => ({ file: who ? rename(id, file, who.artist, who.name || who.title) : file, sc: false });

  await ready;
  await Deno.mkdir(CACHE, { recursive: true });
  // Проверка «не бот» ещё держится — YouTube не спрашиваем: вопрос её продлит
  if (botPaused()) return fromSoundcloud(id, who, new BotCheck());
  // Сначала быстрым путём, потом обычным — см. FAST_CLIENT.
  // net — через прокси обхода: { proxy, signal, label }
  const both = async net => {
    try {
      return await ytdlp(id, true, net);
    } catch (e) {
      // Проверка «не бот» относится к адресу, а не к клиенту: обычный путь её не обойдёт
      if (e instanceof BotCheck) throw e;
      // Через обход беда со связью — это про способ нарезки, а не про клиент
      if (net && (net.signal?.aborted || dpiMod?.netError(e))) throw e;
      log(`↪️ ${id}: быстрый путь не вышел, качаю обычным`);
      return await ytdlp(id, false, net);
    }
  };
  try {
    const b = dpiOn ? await loadBypass() : null;
    if (b && !b.resting()) {
      try {
        return named(await b.run(
          (proxy, signal) => both({ proxy, signal }),
          { bad: e => e instanceof BotCheck || e instanceof AgeCheck, label: ` (${id})` }));
      } catch (e) {
        if (e instanceof BotCheck) {
          log(`🧩 обход: YouTube и через обход просит подтвердить, что не бот. Похоже, VPN не пропускает помощник мимо себя — нужно исключение для ${Deno.execPath()}`);
        }
        if (e instanceof BotCheck || e instanceof AgeCheck) throw e;
        log(`↪️ ${id}: через обход не вышло (${e.message ?? e}), качаю обычным путём`);
      }
    }
    return named(await both(null));
  } catch (e) {
    // 18+ без входа не отдаст ни один путь — копия с SoundCloud выручит и тут
    if (e instanceof BotCheck || e instanceof AgeCheck) return fromSoundcloud(id, who, e);
    throw e;
  }
}

// ── Проверка «не бот» и копия с SoundCloud ───────────────────────────────────
//
// «Sign in to confirm you're not a bot» YouTube устраивает адресу, а не
// треку: пока она держится, не скачается ничего. Чаще всего это у тех, чей
// провайдер сажает многих абонентов на один внешний адрес (CG-NAT). Тогда:
//
//  - минуту YouTube не спрашиваем вовсе — каждый вопрос продлевает проверку;
//  - ищем тот же трек на SoundCloud (там своей проверки нет) и качаем его
//    рядом, как <id>.sc.<ext>. Звук не тот же файл, что на YouTube, поэтому
//    копия играет, только пока YouTube отказывает: заработал — снова он.
//
// Так же устроено в приложениях на ПК (stash.rs) и телефоне (Stash.kt).
// SoundCloud находит примерно половину треков: у части там только отрывок
// на 30 секунд или звук под DRM — такие не годятся.

class BotCheck extends Error {
  constructor(msg = 'YouTube просит подтвердить, что вы не бот') { super(msg); this.code = 'bot'; }
}

/** Ролик 18+: YouTube отдаёт его только аккаунту с подтверждённым возрастом. Паузы не ставит. */
class AgeCheck extends Error {
  constructor() { super('Ролик 18+: YouTube отдаёт его только после входа в аккаунт с подтверждённым возрастом'); this.code = 'age'; }
}

// ── Обход замедления YouTube (dpi.mjs, с 2.18.0) ─────────────────────────────
//
// Включает модуль настройкой «Обход замедления YouTube»: в каждом запросе
// на скачивание приходит dpi=1. Тогда yt-dlp качает через маленький прокси,
// который режет имя сервера в первом пакете, — так фильтр провайдера его не
// узнаёт. Подробности и перебор способов — в dpi.mjs. Файл подгружается
// только при включённом обходе: нет его — помощник работает как раньше.

let dpiOn = false;
/** Модуль dpi.mjs и его Bypass, когда загружены. */
let dpiMod = null, dpiBypass = null;
let dpiLoading = null;

function setDpi(on) {
  if (on === dpiOn) return;
  dpiOn = on;
  log(on ? '🧩 Обход замедления YouTube включён' : '🧩 Обход замедления YouTube выключен');
}

function loadBypass() {
  dpiLoading ??= import('./dpi.mjs')
    .then(m => {
      dpiMod = m;
      dpiBypass = new m.Bypass({ store: `${Deno.env.get('LOCALAPPDATA')}\\lazy-music\\dpi.json`, log });
      if (dpiBypass.good) log(`🧩 обход: начинаю со способа «${dpiBypass.good}» — он работал в прошлый раз`);
      return dpiBypass;
    })
    .catch(e => { log(`⛔ обход: dpi.mjs не загрузился: ${e.message ?? e}`); return null; });
  return dpiLoading;
}

/** Проверка обхода, если идёт: вторая просьба ждёт ту же. */
let checking = null;

/** Ролик для проверки: живёт давно и не удаляется. */
const CHECK_VIDEO = 'dQw4w9WgXcQ';

async function runDpiCheck() {
  await ready;
  const m = await import('./dpi.mjs');
  if (!m.check) throw new Error('dpi.mjs старый: в нём нет проверки');
  // Ссылка на звук — тем же yt-dlp, что качает треки, по возможности через proxy
  const mediaUrl = async proxy => {
    const args = ['-g', '-f', 'bestaudio[ext=m4a]/bestaudio', '--no-playlist', '--no-warnings', '--force-ipv4',
      '--socket-timeout', '10', '--extractor-args', FAST_CLIENT];
    const cookies = newestCookies();
    if (cookies) args.push('--cookies', cookies);
    if (proxy) args.push('--proxy', proxy, ...(m.mitm?.(proxy) ? ['--no-check-certificates'] : []));
    args.push(`https://www.youtube.com/watch?v=${CHECK_VIDEO}`);
    const out = await killable(new Deno.Command(YTDLP, {
      args, env: { PATH: `${BIN};${Deno.env.get('PATH') ?? ''}` },
      stdout: 'piped', stderr: 'piped',
    }), AbortSignal.timeout(45_000));
    const dec = new TextDecoder('utf-8');
    const url = dec.decode(out.stdout).trim().split(/\s+/).find(l => l.startsWith('https://'));
    if (!out.success || !url) throw new Error(dec.decode(out.stderr).trim().split('\n').pop() || 'yt-dlp не дал ссылку');
    return url;
  };
  log('🧩 Проверка обхода началась');
  let report = await m.check({ mediaUrl, log });
  const cookies = cookiesAgeDays();
  report += `\n\ncookies.txt: ${cookies === null ? 'нет' : `${cookies} дн.`}; обход в настройках: ${dpiOn ? 'включён' : 'выключен'}` +
    `${dpiBypass?.good ? `; рабочим запомнен «${dpiBypass.good}»` : ''}${dpiBypass?.resting() ? '; сейчас отдыхает после неудач' : ''}`;
  try {
    const dir = `${Deno.env.get('LOCALAPPDATA')}\\lazy-music`;
    Deno.mkdirSync(dir, { recursive: true });
    Deno.writeTextFileSync(`${dir}\\dpi-check.txt`, report);
  } catch {}
  log('🧩 Проверка обхода закончилась, отчёт — dpi-check.txt');
  return report;
}

const BOT_PAUSE_MS = 60_000;
let botUntil = 0;
const botPaused = () => Date.now() < botUntil;

/** Копия с SoundCloud: уже скачанная, или найти и скачать. Не вышло — исходная беда. */
async function fromSoundcloud(id, who, why) {
  if (who?.nosc) throw why;
  const have = scFile(id);
  if (have) return { file: have, sc: true };
  const found = await soundcloud(id, who).catch(e => { log(`⛔ ${id}: SoundCloud: ${e.message ?? e}`); return null; });
  if (found) return { file: found, sc: true };
  throw why;
}

function scFile(id) {
  for (const ext of AUDIO_EXT) {
    const name = `${id}.sc${ext}`;
    try { if (Deno.statSync(`${CACHE}\\${name}`).size > 0) return name; } catch {}
  }
  return null;
}

/** Уже искали за этот запуск — второй раз тот же трек не ищем. */
const scTried = new Set();

async function soundcloud(id, who) {
  const artist = String(who?.artist ?? '').trim();
  const title = String(who?.title ?? '').trim();
  if (!artist || !title || title === id || scTried.has(id)) return null;
  scTried.add(id);
  const rows = await scSearch(`${artist} ${searchTitle(title)}`);
  for (const row of rows.filter(r => sameTrack(r, artist, title)).slice(0, 3)) {
    try {
      await runYtdlp([
        // Отрывок на 30 секунд — не трек
        '-f', 'bestaudio[format_id!*=preview]', '--no-playlist', '--no-warnings', '-q',
        '--socket-timeout', '15', '-o', `${CACHE}\\${id}.sc.%(ext)s`, row.url,
      ]);
      const f = scFile(id);
      if (f) { log(`🎧 ${id}: копия с SoundCloud — ${f}`); trimCache(); return f; }
    } catch (e) {
      log(`↪️ ${id}: копия с SoundCloud не скачалась: ${e.message ?? e}`);
    }
  }
  log(`ℹ️ ${id}: на SoundCloud не нашёлся`);
  return null;
}

/**
 * Запуск, который можно оборвать целиком. yt-dlp.exe — распаковщик: настоящая
 * программа и её deno.exe — дочерние, и без /T они качали бы дальше.
 */
async function killable(command, signal = null) {
  const child = command.spawn();
  const kill = async () => {
    try {
      const { success } = await new Deno.Command('taskkill', { args: ['/PID', String(child.pid), '/T', '/F'], stdout: 'null', stderr: 'null' }).output();
      if (success) return;
    } catch {}
    try { child.kill(); } catch {}
  };
  if (signal?.aborted) kill(); else signal?.addEventListener('abort', kill, { once: true });
  try { return await child.output(); } finally { signal?.removeEventListener('abort', kill); }
}

async function runYtdlp(args) {
  const out = await new Deno.Command(YTDLP, {
    args: ['--encoding', 'utf-8', ...args],
    env: { PATH: `${BIN};${Deno.env.get('PATH') ?? ''}`, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    stdout: 'piped', stderr: 'piped',
  }).output();
  const dec = new TextDecoder('utf-8');
  if (!out.success) throw new Error(dec.decode(out.stderr).trim().split('\n').pop() || 'yt-dlp failed');
  return dec.decode(out.stdout);
}

const scUrlOk = u => /^https:\/\/(api\.)?soundcloud\.com\//.test(u) && u.length < 300 && !/\s/.test(u);

async function scSearch(q) {
  const text = await runYtdlp([
    '--flat-playlist', '--no-warnings', '--socket-timeout', '10', '--extractor-retries', '1',
    '--print', `%(url)s${SEP}%(title)s${SEP}%(uploader)s${SEP}%(duration)s`, `scsearch5:${q}`,
  ]);
  const field = s => (s ?? '').trim() === 'NA' ? '' : (s ?? '').trim();
  return text.split('\n').map(l => l.split(SEP)).filter(p => p.length >= 3 && scUrlOk(field(p[0])))
    .map(p => ({ url: field(p[0]), title: field(p[1]), uploader: field(p[2]), dur: Math.max(0, Math.round(Number(field(p[3])) || 0)) }));
}

// Сверка находки — как у импорта в приложении на ПК (imports.js): лучше
// пропустить трек, чем поставить чужой.

const BRACKETS = /\((?:[^)]*)\)|\[(?:[^\]]*)\]|\{(?:[^}]*)\}/g;
const ARTICLES = new Set(['the', 'a', 'an']);
const TAIL = new Set(['remaster', 'remastered', 'remix', 'version', 'edit', 'mix', 'live', 'mono', 'stereo',
  'radio', 'original', 'album', 'single', 'acoustic', 'instrumental', 'extended', 'explicit', 'clean',
  'deluxe', 'bonus', 'official', 'audio', 'video', 'lyrics', 'ремастер', 'версия']);

function words(text) {
  return String(text ?? '').toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/ё/g, 'е')
    .replace(BRACKETS, ' ').replace(/\s(?:feat|ft|featuring)\.?\s.*$/, ' ')
    .split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}
const flat = text => words(text).join('');
const core = list => (list.length > 1 && ARTICLES.has(list[0]) ? list.slice(1) : list);
const symbols = text => String(text ?? '').toLowerCase().replace(BRACKETS, '').replace(/\s+/g, '');
const searchTitle = t => String(t ?? '').replace(BRACKETS, ' ').replace(/(^|\s)-+(?=\S)/g, '$1').replace(/\s+/g, ' ').trim() || String(t ?? '').trim();

function headOf(long, short) {
  if (short.length > long.length || !short.every((w, i) => long[i] === w)) return false;
  const next = long[short.length];
  return next === undefined || TAIL.has(next) || /^\d+$/.test(next);
}

function alike(found, wanted) {
  const b = core(words(wanted));
  if (!b.length) return symbols(wanted) !== '' && symbols(found) === symbols(wanted);
  const a = core(words(found));
  if (!a.length) return false;
  if (a.join('') === b.join('')) return true;
  return headOf(a, b) || headOf(b, a);
}

function sameTitle(found, wanted) {
  if (alike(found, wanted)) return true;
  const cut = String(wanted ?? '').indexOf(' - ');
  const head = cut > 0 ? wanted.slice(0, cut) : '';
  return flat(head).length >= 4 && alike(found, head);
}

const firstArtist = a => flat(String(a ?? '').split(/,|&| и | x /i)[0]);

function withoutArtist(title, artist) {
  const cut = String(title ?? '').indexOf(' - ');
  if (cut < 0) return title;
  const who = firstArtist(artist);
  return who.length >= 2 && flat(title.slice(0, cut)).includes(who) ? title.slice(cut + 3) : title;
}

function sameTrack(row, artist, title) {
  if (row.dur && row.dur < 45) return false;     // отрывок или заставка
  const who = firstArtist(artist);
  if (who.length < 2 || !(flat(row.title).includes(who) || flat(row.uploader).includes(who))) return false;
  return sameTitle(row.title, title) || sameTitle(withoutArtist(row.title, artist), title);
}

/**
 * Клиент YouTube visionos — ему не нужна JS-задачка, которую yt-dlp иначе
 * решает для клиента tv через Deno. Замерено 2026-10-17: ссылка за 2,6–2,9 с
 * вместо 4,3, формат тот же (140). Не вышло — обычный путь.
 */
const FAST_CLIENT = 'youtube:player_client=visionos';

async function ytdlp(id, fast, net = null) {
  const args = [
    '-f', 'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best',
    '--no-playlist', '--no-warnings', '-q',
    // Только IPv4. Замерено 2026-10-17: по IPv6 серверы звука YouTube рвут
    // соединение ещё на рукопожатии, а yt-dlp честно повторяет десять раз —
    // полторы минуты на трек и «скачать не удалось». По IPv4 мегабайт за
    // полсекунды. Приложение на ПК и телефон ходят так же
    '--force-ipv4',
    // Если связь всё же рвётся — не держать Мастера полторы минуты
    '--retries', '3',
    '-o', `${CACHE}\\%(id)s.%(ext)s`,
  ];
  if (fast) args.push('--extractor-args', FAST_CLIENT);
  const cookies = newestCookies();
  if (cookies) args.push('--cookies', cookies);
  // Способ «под именем Google» снимает TLS yt-dlp у себя (dpi.mjs, front)
  if (net?.proxy) args.push('--proxy', net.proxy, ...(dpiMod?.mitm?.(net.proxy) ? ['--no-check-certificates'] : []));
  args.push(`https://www.youtube.com/watch?v=${id}`);

  log(`⏬ Качаю с YouTube: ${id}${cookies ? '' : ' (без cookies!)'}${net?.proxy ? ' — через обход' : ''}`);
  const out = await killable(new Deno.Command(YTDLP, {
    args,
    // bin/ добавляем в PATH — там лежит deno.exe, нужный yt-dlp
    // для расшифровки ссылок YouTube (EJS challenge)
    env: { PATH: `${BIN};${Deno.env.get('PATH') ?? ''}` },
    stdout: 'piped', stderr: 'piped',
  }), net?.signal); // сторож обхода обрывает yt-dlp, если через прокси идёт слишком медленно

  if (net?.signal?.aborted) {
    // Оборванный на середине файл yt-dlp оставляет как .part — убрать
    try { for (const e of Deno.readDirSync(CACHE)) if (e.name.startsWith(`${id}.`) && /\.part|\.ytdl$/.test(e.name)) Deno.removeSync(`${CACHE}\\${e.name}`); } catch {}
    throw Object.assign(new Error('оборвано: через обход слишком медленно'), { code: 'slow' });
  }

  if (!out.success) {
    const err = new TextDecoder('utf-8').decode(out.stderr).trim().split('\n').pop() || 'yt-dlp failed';
    log(`⛔ ${id}: ${err}`);
    // Только «not a bot»: «Sign in to confirm your age» — про один ролик 18+,
    // а не про адрес; до 2.15.1 он ставил паузу, и минуту не качалось ничего
    if (/not a bot/i.test(err)) {
      botUntil = Date.now() + BOT_PAUSE_MS;
      throw new BotCheck('YouTube требует подтвердить, что вы не бот. Обычно проходит само за минуту-две; помогают и свежие cookies — см. README модуля.');
    }
    if (/confirm your age|age.restricted/i.test(err)) throw new AgeCheck();
    throw new Error(err);
  }

  const f = cachedFile(id);
  if (!f) throw Object.assign(new Error('Файл не появился в кэше после скачивания'), { code: 'nofile' });
  log(`✅ В кэше: ${f}`);
  // Настоящий звук пришёл — копия с SoundCloud больше не нужна
  const sc = scFile(id);
  if (sc) try { Deno.removeSync(`${CACHE}\\${sc}`); } catch {}
  trimCache();
  return f;
}

// ── Радио: лента без скачивания и каталог Deezer ─────────────────────────────
//
// Радио собирает модуль (scripts/radio.mjs) — так же, как приложение на ПК.
// Помощник даёт ему два кирпича, которых у браузера нет: yt-dlp и Deezer
// без CORS.

const SEP = '\u0001';   // разделитель полей: в названиях роликов не встречается

/** Пускаем только YouTube и поиск yt-dlp — помощник не качалка всего подряд. */
function probeUrlAllowed(u) {
  return u.startsWith('https://www.youtube.com/') || /^ytsearch\d*:/.test(u);
}

async function probe(urls, perUrl) {
  await ready;
  const args = [
    '--flat-playlist', '--playlist-end', String(perUrl),
    // Один недоступный ролик не губит весь заход; без сети не висим минутами
    '--ignore-errors', '--socket-timeout', '10', '--extractor-retries', '1',
    // Без --encoding yt-dlp печатает в кодовой странице консоли: узкий
    // пробел из названий приходил «�» (замерено 2026-11-06; на ПК так же)
    '--force-ipv4', '--no-warnings', '--encoding', 'utf-8',
    '--print', `%(id)s${SEP}%(title)s${SEP}%(uploader)s${SEP}%(playlist_title)s`,
  ];
  const cookies = newestCookies();
  if (cookies) args.push('--cookies', cookies);
  // Обход — только уже найденным способом: перебирать его ради ленты радио долго
  const viaBypass = dpiOn ? dpiBypass?.knownUrl() : null;
  if (viaBypass) args.push('--proxy', viaBypass, ...(dpiMod?.mitm?.(viaBypass) ? ['--no-check-certificates'] : []));
  args.push(...urls);
  const out = await new Deno.Command(YTDLP, {
    args,
    env: { PATH: `${BIN};${Deno.env.get('PATH') ?? ''}`, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    stdout: 'piped', stderr: 'piped',
  }).output();
  const dec = new TextDecoder('utf-8');
  const field = s => (s ?? '').trim() === 'NA' ? '' : (s ?? '').trim();
  const rows = dec.decode(out.stdout).split('\n').map(l => l.split(SEP))
    .filter(p => p.length >= 2 && ID_RE.test(field(p[0])))
    .map(p => ({ id: field(p[0]), title: field(p[1]), uploader: field(p[2]), source: field(p[3]) }));
  if (!rows.length && !out.success) {
    const err = dec.decode(out.stderr).trim().split('\n').pop() || 'yt-dlp failed';
    throw new Error(err);
  }
  return rows;
}

const DEEZER_PATH = /^\/(search|artist)[/?][\w/?=&%.+,-]*$/;

// ── yt-dlp: версия и обновление ──────────────────────────────────────────────

/** Версия бинарника, вида 2026.08.19. */
async function ytdlpVersion(exe = YTDLP) {
  const out = await new Deno.Command(exe, {
    args: ['--version'], stdout: 'piped', stderr: 'piped',
  }).output();
  if (!out.success) throw new Error('yt-dlp не отвечает');
  return new TextDecoder('utf-8').decode(out.stdout).trim();
}

/**
 * Возраст версии в днях. Выпуски yt-dlp называются датой, поэтому дату
 * можно прочитать прямо из номера, не ходя в сеть.
 */
function versionAgeDays(version) {
  const parts = String(version ?? '').split('.');
  if (parts.length < 3) return null;
  const y = Number(parts[0]), mo = Number(parts[1]), d = Number(parts[2]);
  if (!y || !mo || !d) return null;
  return Math.floor((Date.now() - Date.UTC(y, mo - 1, d)) / 86400000);
}


// ── HTTP API ─────────────────────────────────────────────────────────────────

// Адреса этой самой машины. Foundry открывают не только по localhost, но и по
// адресу в локальной сети — это тот же компьютер, и его запросы законные.
// Список считается один раз и кэшируется: интерфейсы за сессию не меняются.
let _localHosts = null;

function localHosts() {
  if (_localHosts) return _localHosts;
  _localHosts = new Set(['localhost', '127.0.0.1', '::1']);
  try {
    for (const ni of Deno.networkInterfaces()) _localHosts.add(ni.address);
  } catch { /* нет прав или API недоступен — остаёмся на localhost */ }
  return _localHosts;
}

function json(obj, status = 200, origin = null) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  return new Response(JSON.stringify(obj), {
    status,
    headers,
  });
}

/** Исполнитель и название из запроса — для поиска на SoundCloud. */
function who(u) {
  const artist = (u.searchParams.get('a') ?? '').slice(0, 200);
  const title = (u.searchParams.get('t') ?? '').slice(0, 300);
  const name = (u.searchParams.get('n') ?? '').slice(0, 300);
  const nosc = u.searchParams.get('nosc') === '1';
  return title || name || nosc ? { artist, title, name, nosc } : null;
}

async function handler(req) {
  const u = new URL(req.url);
  const id = u.searchParams.get('id') ?? '';
  const origin = req.headers.get('origin');

  // Чужой сайт, переведший своё имя на 127.0.0.1 (DNS rebinding), шлёт GET
  // как «same-origin» и без Origin — его выдаёт имя в Host (оно же в req.url)
  if (!localHosts().has(u.hostname.replace(/^\[|\]$/g, ''))) return json({ error: 'host not allowed' }, 403);

  // The helper is a local desktop companion. Do not expose its download and
  // cache-management endpoints to arbitrary websites opened in the GM browser.
  // Без Origin браузер шлёт простые запросы чужих страниц (<img src>,
  // <audio src>) — их узнаём по Sec-Fetch-Site. curl и прочие программы этого
  // заголовка не шлют и проходят, как раньше
  if (!origin) {
    const site = req.headers.get('sec-fetch-site');
    if (site && site !== 'same-origin' && site !== 'none') return json({ error: 'origin not allowed' }, 403);
  }
  if (origin) {
    let host = '';
    // URL.hostname keeps the brackets around IPv6 literals — strip them.
    try { host = new URL(origin).hostname.replace(/^\[|\]$/g, ''); } catch {}
    if (!localHosts().has(host)) {
      return json({ error: 'origin not allowed' }, 403);
    }
    // Откуда пришла страница Foundry — по этому адресу слежение спросит,
    // жив ли сервер, если Foundry запущен без своего окна (node main.js)
    if (/^https?:/.test(origin)) {
      seenOrigins.delete(origin);
      seenOrigins.add(origin);
      if (seenOrigins.size > 3) seenOrigins.delete(seenOrigins.values().next().value);
    }
  }

  // Настройка модуля «Обход замедления YouTube» приезжает с каждым скачиванием
  if (u.searchParams.has('dpi')) setDpi(u.searchParams.get('dpi') === '1');

  if (u.pathname === '/api/ping') return json({ ok: true, ...ME }, 200, origin);

  if (u.pathname === '/api/quit') {
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, origin);
    log('🔁 Уступаю место помощнику из обновлённого модуля.');
    setTimeout(() => Deno.exit(0), 100);
    return json({ bye: true }, 200, origin);
  }

  if (u.pathname === '/api/yt/ensure') {
    if (!ID_RE.test(id)) return json({ ready: false, error: 'Некорректный ID видео', code: 'badid' }, 400, origin);
    try {
      const { file, sc } = await download(id, who(u));
      return json({ ready: true, url: urlOf(file), sc }, 200, origin);
    } catch (e) {
      return json({ ready: false, error: String(e.message ?? e), bot: e instanceof BotCheck, code: e.code, cookies: e instanceof BotCheck ? cookiesAgeDays() : undefined }, 502, origin);
    }
  }

  if (u.pathname === '/api/yt/prefetch') {
    if (!ID_RE.test(id)) return json({ started: false }, 400, origin);
    download(id, who(u)).catch(() => {});
    return json({ started: true }, 200, origin);
  }

  if (u.pathname === '/api/probe') {
    const urls = u.searchParams.getAll('u').filter(probeUrlAllowed).slice(0, 20);
    const n = Math.max(1, Math.min(60, Number(u.searchParams.get('n')) || 20));
    if (!urls.length) return json({ error: 'нет адресов' }, 400, origin);
    try {
      return json({ rows: await probe(urls, n) }, 200, origin);
    } catch (e) {
      log(`⛔ Радио: лента не собралась: ${e.message ?? e}`);
      return json({ error: String(e.message ?? e) }, 502, origin);
    }
  }

  if (u.pathname === '/api/deezer') {
    const path = u.searchParams.get('path') ?? '';
    if (!DEEZER_PATH.test(path)) return json({ error: 'path not allowed' }, 400, origin);
    try {
      const r = await fetch(`https://api.deezer.com${path}`, { signal: AbortSignal.timeout(15000) });
      return new Response(await r.text(), {
        status: r.status,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
        },
      });
    } catch (e) {
      return json({ error: String(e.message ?? e) }, 502, origin);
    }
  }

  // Тело — без заголовка Content-Type: application/json, иначе браузер шлёт
  // предварительный запрос, а его помощник не понимает
  if (u.pathname === '/api/cache/names') {
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, origin);
    const names = await req.json().catch(() => null);
    const urls = {};
    try {
      for (const e of [...Deno.readDirSync(CACHE)]) {
        const vid = e.isFile && audioName(e.name) ? idOf(stemOf(e.name)) : null;
        if (!vid || inFlight.has(vid) || !Object.hasOwn(names ?? {}, vid)) continue;
        const n = names[vid];
        const file = rename(vid, e.name, String(n?.a ?? '').slice(0, 200), String(n?.t ?? '').slice(0, 300));
        if (file !== e.name) urls[vid] = urlOf(file);
      }
    } catch {}
    return json({ urls }, 200, origin);
  }

  if (u.pathname === '/api/edits') {
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, origin);
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'bad list' }, 400, origin);
    const want = Object.fromEntries(Object.entries(body)
      .filter(([id, key]) => ID_RE.test(id) && /^[a-z0-9]{4,24}$/.test(key)).slice(0, 2000));
    const job = editsLine.then(() => syncEdits(want));
    editsLine = job.catch(() => {});
    return json({ urls: await job }, 200, origin);
  }

  if (u.pathname === '/api/cache/keep') {
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, origin);
    const body = await req.json().catch(() => null);
    if (!Array.isArray(body)) return json({ error: 'bad list' }, 400, origin);
    const list = body.filter(x => typeof x === 'string' && ID_RE.test(x)).slice(0, 20000);
    try {
      await Deno.mkdir(CACHE, { recursive: true });
      Deno.writeTextFileSync(KEPT, JSON.stringify(list));
    } catch (e) {
      return json({ error: String(e.message ?? e) }, 500, origin);
    }
    return json({ kept: list.length }, 200, origin);
  }

  if (u.pathname === '/api/cache/status') {
    let files = 0, bytes = 0;
    try {
      for (const e of Deno.readDirSync(CACHE)) {
        if (!e.isFile || e.name === 'kept.json') continue;
        files++;
        try { bytes += Deno.statSync(`${CACHE}\\${e.name}`).size; } catch {}
      }
    } catch {}
    return json({ files, bytes }, 200, origin);
  }

  if (u.pathname === '/api/cache/clear') {
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, origin);
    let cleared = 0, freed = 0;
    try {
      for (const e of [...Deno.readDirSync(CACHE)]) {
        if (!e.isFile || e.name === 'kept.json') continue;
        const p = `${CACHE}\\${e.name}`;
        try {
          const size = Deno.statSync(p).size;
          Deno.removeSync(p);
          cleared++;
          freed += size;
        } catch {} // файл занят (играет прямо сейчас) — пропускаем
      }
    } catch {}
    log(`🧹 Кэш очищен вручную: ${cleared} файлов, ${(freed / 1048576).toFixed(0)} МБ`);
    return json({ cleared, freed }, 200, origin);
  }

  if (u.pathname === '/api/cache/open') {
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, origin);
    try {
      await Deno.mkdir(CACHE, { recursive: true });
      new Deno.Command('explorer.exe', {
        args: [CACHE],
        stdin: 'null',
        stdout: 'null',
        stderr: 'null',
      }).spawn();
      return json({ opened: true }, 200, origin);
    } catch (e) {
      return json({ opened: false, error: String(e.message ?? e) }, 500, origin);
    }
  }

  // Проверка обхода (с 2.18.1): что именно не даёт качать — текстом
  if (u.pathname === '/api/dpi/check') {
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, origin);
    try {
      checking ??= runDpiCheck().finally(() => { checking = null; });
      return json({ report: await checking }, 200, origin);
    } catch (e) {
      return json({ error: String(e.message ?? e) }, 500, origin);
    }
  }

  if (u.pathname === '/api/ytdlp/version') {
    try {
      const version = await ytdlpVersion();
      return json({ version, ageDays: versionAgeDays(version) }, 200, origin);
    } catch (e) {
      return json({ error: String(e.message ?? e) }, 500, origin);
    }
  }

  // Обновление самого yt-dlp: он заменяет себя по -U. Помощник при этом
  // перезапускать не надо — бинарник поднимается заново на каждое скачивание.
  if (u.pathname === '/api/ytdlp/update') {
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, origin);
    await ready;
    const before = await ytdlpVersion().catch(() => null);
    log('⬆️ Обновляю yt-dlp…');
    const out = await new Deno.Command(YTDLP, {
      args: ['-U'], stdout: 'piped', stderr: 'piped',
    }).output();
    const dec = new TextDecoder('utf-8');
    const text = (dec.decode(out.stdout) + dec.decode(out.stderr)).trim();
    const after = await ytdlpVersion().catch(() => before);
    if (!out.success) {
      const last = text.split(String.fromCharCode(10)).pop() || 'yt-dlp -U failed';
      log(`⛔ Обновить yt-dlp не удалось: ${last}`);
      return json({ updated: false, from: before, to: after, error: last }, 502, origin);
    }
    const updated = Boolean(before) && Boolean(after) && before !== after;
    log(updated ? `✅ yt-dlp обновлён: ${before} → ${after}` : `ℹ️ yt-dlp уже свежий: ${after}`);
    return json({ updated, from: before, to: after, ageDays: versionAgeDays(after) }, 200, origin);
  }


  return json({ error: 'not found' }, 404, origin);
}

// ── Переезд из папки модуля ──────────────────────────────────────────────────

/** Кэш из папки модуля (до 2.12.0) — в Data/lazy-music-cache. */
function moveOldCache() {
  let moved = 0;
  try {
    Deno.mkdirSync(CACHE, { recursive: true });
    for (const e of [...Deno.readDirSync(OLD_CACHE)]) {
      if (!e.isFile) continue;
      try { Deno.renameSync(`${OLD_CACHE}\\${e.name}`, `${CACHE}\\${e.name}`); moved++; } catch {}
    }
    Deno.removeSync(OLD_CACHE); // удалится, только если опустела
  } catch {}
  if (moved) log(`📦 Кэш переехал из папки модуля, файлов: ${moved}`);
}

/**
 * Где модуль — для приложения Lazy Music на ПК: оно читает наш кэш. Данные
 * Foundry бывают где угодно (D:\Foundry\<мир>\Data), а в настройки Foundry,
 * где лежит ключ лицензии, приложение не заглядывает.
 */
function tellWhere() {
  try {
    const dir = `${Deno.env.get('LOCALAPPDATA')}\\lazy-music`;
    Deno.mkdirSync(dir, { recursive: true });
    Deno.writeTextFileSync(`${dir}\\foundry.json`, JSON.stringify({ module: Deno.realPathSync(MODULE) }));
  } catch {}
}

function samePath(a, b) {
  try { return Deno.realPathSync(a).toLowerCase() === Deno.realPathSync(b).toLowerCase(); }
  catch { return false; }
}

/**
 * yt-dlp в модуле новее нашей копии (вышла новая версия модуля) — берём его.
 * Наша могла обновиться кнопкой (-U) и оказаться свежее модульной — тогда
 * остаётся своя. Версии — даты (2026.08.19), их можно сравнивать строкой.
 *
 * Модульный файл не запускаем: запущенный, он держал бы папку модуля, как
 * раньше deno.exe. Версию спрашиваем у его копии, и только когда в модуле
 * лежит не тот файл, что в прошлый раз (метка — размер и время).
 */
async function syncYtdlp() {
  const theirs = `${MODULE}\\server\\bin\\yt-dlp.exe`;
  let st;
  try { st = Deno.statSync(theirs); } catch { return; } // в модуле нет — сверять не с чем
  if (samePath(theirs, YTDLP)) return;                  // запущены прямо из модуля
  const MARK  = `${BIN}\\yt-dlp.module`;
  const mark  = `${st.size}:${st.mtime?.getTime() ?? 0}`;
  let seen = '';
  try { seen = Deno.readTextFileSync(MARK); } catch {}
  if (seen === mark) return;
  const probe = `${BIN}\\yt-dlp.probe.exe`;
  Deno.mkdirSync(BIN, { recursive: true });
  Deno.copyFileSync(theirs, probe);
  try {
    const [mine, fresh] = await Promise.all([
      ytdlpVersion().catch(() => ''),
      ytdlpVersion(probe).catch(() => ''),
    ]);
    if (fresh && fresh > mine) {
      Deno.copyFileSync(probe, YTDLP);
      log(`⬆️ yt-dlp из модуля: ${mine || 'нет'} → ${fresh}`);
    }
  } finally {
    try { Deno.removeSync(probe); } catch {}
  }
  Deno.writeTextFileSync(MARK, mark);
}

// ── Слежение за Foundry: закрыли Foundry → помощник выходит сам ──────────────

/** Адреса страниц Foundry, с которых приходили запросы, — свежие в конце. */
const seenOrigins = new Set();

/** Отвечает ли сервер Foundry по адресу (`/api/status` есть у всех версий). */
async function serverAnswers(origin) {
  try {
    const res = await fetch(`${origin}/api/status`, { signal: AbortSignal.timeout(3000) });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Открыт ли Foundry: окно программы — или сервер без окна (`node main.js`,
 * так его поднимают на выделенной машине и из других запускалок). Сервер
 * ищем по адресам, откуда приходила страница, и по обычному 30000.
 */
async function foundryRunning() {
  try {
    const out = await new Deno.Command('tasklist', {
      args: ['/FI', 'IMAGENAME eq Foundry Virtual Tabletop.exe', '/FO', 'CSV', '/NH'],
      stdout: 'piped', stderr: 'null',
    }).output();
    if (new TextDecoder().decode(out.stdout).includes('Foundry Virtual Tabletop')) return true;
  } catch {
    return true; // не смогли проверить — лучше остаться работать
  }
  for (const origin of new Set([...seenOrigins, 'http://127.0.0.1:30000'])) {
    if (await serverAnswers(origin)) return true;
  }
  return false;
}

function startWatchdog() {
  let misses = 0;
  setInterval(async () => {
    if (await foundryRunning()) { misses = 0; return; }
    if (++misses >= 2) {
      log('🚪 Foundry закрыт — выхожу.');
      Deno.exit(0);
    }
  }, 60_000);
}

// ── Старт ────────────────────────────────────────────────────────────────────

/**
 * Порт занят. Там такой же помощник — выходим; прежней версии или от другой
 * папки данных — просим уйти: Foundry, закрытый и открытый сразу после
 * обновления модуля, иначе остался бы со старым.
 */
async function takeOver() {
  const base = `http://127.0.0.1:${PORT}/api`;
  const it = await fetch(`${base}/ping`, { signal: AbortSignal.timeout(3000) }).then(r => r.json()).catch(() => null);
  if (!it?.ok) { log(`⛔ Порт ${PORT} занят другой программой — выхожу.`); return false; }
  if (it.v === ME.v && it.module === ME.module) { console.log('Помощник уже запущен — выходим.'); return false; }
  log(`🔁 Работает помощник ${it.v || 'до 2.19.0'} — меняю на ${ME.v}`);
  if (it.v !== undefined) {
    await fetch(`${base}/quit`, { method: 'POST', signal: AbortSignal.timeout(3000) }).then(r => r.body?.cancel()).catch(() => {});
    return true;
  }
  // До 2.19.0 просить было некого. Трогаем только свой же deno.exe — по полному пути
  const mine = Deno.execPath().replaceAll("'", "''");
  await new Deno.Command('powershell', {
    args: ['-NoProfile', '-Command', `Get-Process deno | Where-Object { $_.Path -eq '${mine}' -and $_.Id -ne ${Deno.pid} } | Stop-Process -Force`],
    stdout: 'null', stderr: 'null',
  }).output().catch(() => {});
  return true;
}

for (let i = 0; ; i++) {
  try {
    Deno.serve({
      hostname: '127.0.0.1',
      port: PORT,
      onListen: () => log(`🎵 Lazy Music helper запущен на 127.0.0.1:${PORT}`),
    }, handler);
    break;
  } catch (e) {
    if (!(e instanceof Deno.errors.AddrInUse)) throw e;
    if (i === 0 && !await takeOver()) Deno.exit(0);
    if (i >= 40) { log('⛔ Прежний помощник не ушёл — выхожу.'); Deno.exit(0); }
    await new Promise(r => setTimeout(r, 250));
  }
}

if (!Deno.args.includes('--stay')) startWatchdog();
moveOldCache();
tellWhere();
ready = syncYtdlp().catch(e => log(`⚠️ yt-dlp из модуля не взят: ${e.message ?? e}`));
trimCache();
nameOld();
