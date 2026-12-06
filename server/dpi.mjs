/**
 * Lazy Music — обход замедления YouTube (с 2.18.0). Для тех, у кого провайдер
 * замедляет YouTube фильтром (DPI), например в России.
 *
 * Фильтр узнаёт YouTube по имени сервера (SNI) в первом пакете защищённого
 * соединения — ClientHello. Если это имя порезать на части (два TLS-записи
 * и/или два TCP-пакета), фильтр его не собирает и не замедляет, а сервер
 * Google собирает как ни в чём не бывало. Так работают ByeDPI и SpoofDPI.
 *
 * Здесь это маленький HTTP-прокси (CONNECT) на 127.0.0.1: через него качает
 * только yt-dlp помощника. Драйверов нет, система и VPN не трогаются — в
 * отличие от zapret и GoodbyeDPI, которые перехватывают весь трафик и потому
 * ссорятся с VPN. Но VPN должен пропускать помощник (deno.exe) мимо себя:
 * иначе соединение всё равно уйдёт через VPN.
 *
 * Способов нарезки несколько: фильтры у провайдеров разные и меняются.
 * Bypass перебирает их, пока один не даст нормальную скорость, запоминает
 * его в файле и дальше начинает с него. Не помог ни один — помощник качает
 * обычным путём (через VPN, с cookies), а обход пробует снова через 10 минут.
 *
 * Файл живёт рядом с helper.mjs; помощник подгружает его, только когда обход
 * включён, — без файла помощник работает как раньше.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── ClientHello ──────────────────────────────────────────────────────────────

/**
 * Где в ClientHello имя сервера: { start, len } — смещения от начала записи.
 * null — это не ClientHello или имени в нём нет.
 */
export function findSni(b) {
  try {
    if (b.length < 5 + 4 || b[0] !== 0x16 || b[5] !== 0x01) return null;
    const end = Math.min(b.length, 5 + ((b[3] << 8) | b[4]));
    let p = 5 + 4 + 2 + 32;                       // заголовок рукопожатия, версия, random
    p += 1 + b[p];                                // session id
    p += 2 + ((b[p] << 8) | b[p + 1]);            // шифры
    p += 1 + b[p];                                // сжатие
    const extEnd = Math.min(end, p + 2 + ((b[p] << 8) | b[p + 1]));
    p += 2;
    while (p + 4 <= extEnd) {
      const type = (b[p] << 8) | b[p + 1];
      const len = (b[p + 2] << 8) | b[p + 3];
      p += 4;
      if (type === 0 && len >= 5) {
        // список имён: длина (2), тип имени (1), длина имени (2), имя
        const nameLen = (b[p + 3] << 8) | b[p + 4];
        const start = p + 5;
        if (b[p + 2] !== 0 || start + nameLen > extEnd) return null;
        return { start, len: nameLen };
      }
      p += len;
    }
  } catch {}
  return null;
}

/** Делит первую TLS-запись на несколько по смещениям cuts (от начала записи). */
export function splitRecord(b, cuts) {
  const bodyLen = (b[3] << 8) | b[4];
  const end = 5 + bodyLen;
  const points = [...new Set(cuts)].filter(c => c > 5 && c < end).sort((x, y) => x - y);
  if (!points.length) return { data: b, bounds: [] };
  const parts = [];
  const bounds = [];
  let from = 5, size = 0;
  for (const to of [...points, end]) {
    const rec = new Uint8Array(5 + to - from);
    rec.set([b[0], b[1], b[2], (to - from) >> 8, (to - from) & 0xff]);
    rec.set(b.subarray(from, to), 5);
    parts.push(rec);
    size += rec.length;
    bounds.push(size);
    from = to;
  }
  const tail = b.subarray(end);                   // что пришло после первой записи
  const data = new Uint8Array(size + tail.length);
  let o = 0;
  for (const r of parts) { data.set(r, o); o += r.length; }
  data.set(tail, o);
  bounds.pop();                                   // конец последней записи — не разрез
  return { data, bounds };
}

/** Режет данные на куски по смещениям (каждый уйдёт отдельным TCP-пакетом). */
function cutAt(data, points) {
  const ps = [...new Set(points)].filter(p => p > 0 && p < data.length).sort((x, y) => x - y);
  const out = [];
  let from = 0;
  for (const p of [...ps, data.length]) { out.push(data.subarray(from, p)); from = p; }
  return out;
}

/**
 * Способы нарезки, от самого действенного по опыту ByeDPI в России.
 * Каждый получает ClientHello и место имени, отдаёт куски на отправку.
 */
export const STRATEGIES = {
  // Имя разрезано и по TLS-записям, и по пакетам: каждая запись — свой пакет,
  // плюс первый байт отдельно
  'tlsrec+split': (b, sni) => {
    const { data, bounds } = splitRecord(b, [sni.start + 1]);
    return cutAt(data, [1, ...bounds]);
  },
  // Только TLS-записи, одним пакетом
  'tlsrec': (b, sni) => [splitRecord(b, [sni.start + 1]).data],
  // Имя на три записи, каждая — свой пакет
  'tlsrec3': (b, sni) => {
    const { data, bounds } = splitRecord(b, [sni.start + 1, sni.start + Math.max(2, sni.len >> 1)]);
    return cutAt(data, bounds);
  },
  // Только пакеты: имя разрезано посередине
  'split-sni': (b, sni) => cutAt(b, [sni.start + Math.max(1, sni.len >> 1)]),
  // Только пакеты: первый байт отдельно
  'split-1': b => cutAt(b, [1]),
};
export const ORDER = Object.keys(STRATEGIES);

// ── Прокси ───────────────────────────────────────────────────────────────────

async function readHead(conn, limit = 8192) {
  const buf = new Uint8Array(limit);
  let n = 0;
  while (n < limit) {
    const r = await conn.read(buf.subarray(n));
    if (r === null) return null;
    n += r;
    const s = dec.decode(buf.subarray(0, n));
    const i = s.indexOf('\r\n\r\n');
    if (i >= 0) return { head: s.slice(0, i), rest: buf.slice(enc.encode(s.slice(0, i + 4)).length, n) };
  }
  return null;
}

/**
 * Дочитывает ClientHello целиком (первую запись). Без тайм-аута нарочно:
 * брошенный по тайм-ауту read остался бы ждать и съел бы следующие данные.
 */
async function readHello(conn, first) {
  let b = first;
  const need = () => (b.length >= 5 && b[0] === 0x16 ? 5 + ((b[3] << 8) | b[4]) : 0);
  while (b.length < need()) {
    const chunk = new Uint8Array(16384);
    const r = await conn.read(chunk);
    if (r === null) break;
    const nb = new Uint8Array(b.length + r);
    nb.set(b); nb.set(chunk.subarray(0, r), b.length);
    b = nb;
  }
  return b;
}

async function resolve4(host) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return host;
  // Только IPv4: по IPv6 серверы звука YouTube рвут соединение (см. helper.mjs)
  try { const a = await Deno.resolveDns(host, 'A'); if (a.length) return a[0]; } catch {}
  return host;
}

async function writeAll(conn, data) {
  let o = 0;
  while (o < data.length) o += await conn.write(data.subarray(o));
}

/**
 * Запускает прокси со способом strategy на 127.0.0.1 (порт выбирает система).
 * → { port, url, stats: { down, conns, errors }, close() }.
 * Пускает только на порт 443: помощнику больше ничего не нужно.
 */
export function startProxy(strategy, { log = () => {}, gapMs = 5, connect = null } = {}) {
  const shape = STRATEGIES[strategy];
  if (!shape) throw new Error(`нет способа ${strategy}`);
  const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const stats = { down: 0, conns: 0, errors: 0 };
  const open = new Set();

  async function serve(client) {
    let upstream = null;
    open.add(client);
    try {
      const req = await readHead(client);
      const m = req && /^CONNECT ([^\s:]+):(\d+) HTTP\/1\.[01]$/i.exec(req.head.split('\r\n')[0]);
      if (!m || m[2] !== '443') {
        await writeAll(client, enc.encode('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'));
        return;
      }
      const host = m[1];
      try {
        // connect — подмена для самопроверки (tools/dpi-selftest.mjs)
        upstream = connect ? await connect(host) : await Deno.connect({ hostname: await resolve4(host), port: 443 });
      } catch (e) {
        stats.errors++;
        log(`🧩 обход: нет связи с ${host}: ${e.message ?? e}`);
        await writeAll(client, enc.encode('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'));
        return;
      }
      open.add(upstream);
      try { upstream.setNoDelay(true); } catch {}
      stats.conns++;
      await writeAll(client, enc.encode('HTTP/1.1 200 Connection Established\r\n\r\n'));

      // Первый пакет клиента — ClientHello: его и режем
      let hello = req.rest;
      if (!hello.length) {
        const chunk = new Uint8Array(16384);
        const r = await client.read(chunk);
        if (r === null) return;
        hello = chunk.slice(0, r);
      }
      hello = await readHello(client, hello);
      const sni = findSni(hello);
      const pieces = sni ? shape(hello, sni) : [hello];
      for (let i = 0; i < pieces.length; i++) {
        if (i) await sleep(gapMs);
        await writeAll(upstream, pieces[i]);
      }

      // Дальше — просто труба в обе стороны
      const up = client.readable.pipeTo(upstream.writable).catch(() => {});
      const down = upstream.readable
        .pipeThrough(new TransformStream({ transform(c, ctl) { stats.down += c.length; ctl.enqueue(c); } }))
        .pipeTo(client.writable).catch(() => {});
      await Promise.race([up, down]);
    } catch {
      stats.errors++;
    } finally {
      for (const c of [client, upstream]) {
        if (!c) continue;
        open.delete(c);
        try { c.close(); } catch {}
      }
    }
  }

  (async () => {
    try { for await (const c of listener) serve(c); } catch {}
  })();

  const port = listener.addr.port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    stats,
    close() {
      try { listener.close(); } catch {}
      for (const c of open) try { c.close(); } catch {}
      open.clear();
    },
  };
}

// ── Перебор способов ─────────────────────────────────────────────────────────

/** Ошибка «медленно» — сторож оборвал yt-dlp: этот способ фильтр не обманул. */
export class Slow extends Error {
  constructor(msg) { super(msg); this.code = 'slow'; }
}

/** Похоже ли на беду со связью, а не с самим роликом. */
export const netError = e => {
  if (e?.code === 'slow') return true;
  const m = String(e?.message ?? e);
  // «HTTP Error 403/404» — ответ сервера, связь в порядке
  if (/HTTP Error 4\d\d/i.test(m)) return false;
  return /timed? ?out|reset|refused|aborted|ConnectionError|SSL|EOF|Unable to download|getaddrinfo|Tunnel|proxy|10054|10060|10061/i.test(m);
};

/**
 * Перебор способов с памятью.
 *   store  — путь к файлу, где помнить удачный способ (null — не помнить);
 *   run(proxyUrl, signal) — качает через прокси, бросает ошибку при неудаче;
 *   bad(e) — ошибку не лечит другой способ (например «не бот») — бросить сразу.
 * Сторож: за каждые window мс через прокси должно прийти не меньше minBytes,
 * иначе yt-dlp обрывается и пробуется следующий способ.
 */
export class Bypass {
  constructor({ store = null, log = () => {}, window = 12_000, minBytes = 512 * 1024, restMs = 10 * 60_000, gapMs = 5 } = {}) {
    Object.assign(this, { store, log, window, minBytes, restMs, gapMs });
    this.proxies = new Map();
    this.good = null;
    this.restUntil = 0;
    try { if (store) this.good = JSON.parse(Deno.readTextFileSync(store)).strategy ?? null; } catch {}
    if (!STRATEGIES[this.good]) this.good = null;
  }

  /** Обход отдыхает: недавно не помог ни один способ. */
  resting(now = Date.now()) { return now < this.restUntil; }

  proxy(strategy) {
    let p = this.proxies.get(strategy);
    if (!p) { p = startProxy(strategy, { log: this.log, gapMs: this.gapMs }); this.proxies.set(strategy, p); }
    return p;
  }

  /** Адрес прокси удачного способа — для коротких запросов без перебора. null — не знаем. */
  knownUrl() { return this.good && !this.resting() ? this.proxy(this.good).url : null; }

  remember(strategy) {
    if (this.good === strategy) return;
    this.good = strategy;
    try { if (this.store) Deno.writeTextFileSync(this.store, JSON.stringify({ strategy, at: new Date().toISOString() })); } catch {}
  }

  /** Одна попытка со сторожем скорости. */
  async attempt(strategy, run) {
    const p = this.proxy(strategy);
    const ac = new AbortController();
    let last = p.stats.down, slow = null;
    const timer = setInterval(() => {
      const got = p.stats.down - last;
      last = p.stats.down;
      if (got < this.minBytes) { slow = new Slow(`через «${strategy}» за ${this.window / 1000} с пришло ${Math.round(got / 1024)} КБ`); ac.abort(); }
    }, this.window);
    try {
      const r = await run(p.url, ac.signal);
      if (slow) throw slow;
      return r;
    } catch (e) {
      throw slow ?? e;
    } finally {
      clearInterval(timer);
    }
  }

  /**
   * Качает, перебирая способы; начинает с удачного. Ошибку не про связь
   * (ролик удалён, «не бот») бросает сразу — другой способ её не вылечит.
   */
  async run(run, { bad = () => false, label = '' } = {}) {
    if (this.resting()) throw new Error('обход отдыхает: недавно не помог ни один способ');
    const order = this.good ? [this.good, ...ORDER.filter(s => s !== this.good)] : ORDER;
    let lastErr = null;
    for (const s of order) {
      try {
        const r = await this.attempt(s, run);
        if (this.good !== s) this.log(`🧩 обход: работает способ «${s}»${label}`);
        this.remember(s);
        return r;
      } catch (e) {
        if (bad(e) || !netError(e)) throw e;
        lastErr = e;
        this.log(`🧩 обход: способ «${s}» не помог${label}: ${e.message ?? e}`);
      }
    }
    this.restUntil = Date.now() + this.restMs;
    this.log(`🧩 обход: не помог ни один способ — качаю обычным путём, снова попробую через ${Math.round(this.restMs / 60000)} мин`);
    throw lastErr ?? new Error('обход не помог');
  }

  close() { for (const p of this.proxies.values()) p.close(); this.proxies.clear(); }
}
