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

// ── Сокет Windows напрямую (с 2.18.2) ───────────────────────────────────────
//
// Нарезки мало, если фильтр собирает пакеты заново: так ТСПУ в России к
// зиме 2026 — youtube.com просто не отвечает. ByeDPI тогда берёт приёмы
// уровнем ниже; два из них есть в обычном Winsock, без драйверов:
//   OOB — к куску приписан один «срочный» байт (MSG_OOB). Сервер выкидывает
//         его из потока, а фильтр считает частью ClientHello и имени не видит;
//   disorder — кусок уходит с TTL=1 и умирает на первом же роутере. Фильтр
//         видит дыру в потоке, а система через долю секунды перепосылает
//         кусок с обычным TTL, и сервер собирает всё как было.
// Deno.Conn так не умеет, поэтому сокет к серверу для этих способов свой —
// через FFI к ws2_32.dll (помощник запущен с -A, FFI разрешён).

let ws;
function winsock() {
  if (ws !== undefined) return ws;
  ws = null;
  if (Deno.build.os !== 'windows') return ws;
  try {
    const S = 'u64';
    const lib = Deno.dlopen('ws2_32.dll', {
      WSAStartup: { parameters: ['u16', 'buffer'], result: 'i32' },
      socket: { parameters: ['i32', 'i32', 'i32'], result: S },
      // nonblocking — вызов идёт в отдельном потоке и не держит помощник
      connect: { parameters: [S, 'buffer', 'i32'], result: 'i32', nonblocking: true },
      recv: { parameters: [S, 'buffer', 'i32', 'i32'], result: 'i32', nonblocking: true },
      sendAsync: { name: 'send', parameters: [S, 'buffer', 'i32', 'i32'], result: 'i32', nonblocking: true },
      send: { parameters: [S, 'buffer', 'i32', 'i32'], result: 'i32' },
      setsockopt: { parameters: [S, 'i32', 'i32', 'buffer', 'i32'], result: 'i32' },
      getsockopt: { parameters: [S, 'i32', 'i32', 'buffer', 'buffer'], result: 'i32' },
      shutdown: { parameters: [S, 'i32'], result: 'i32' },
      closesocket: { parameters: [S], result: 'i32' },
      bind: { parameters: [S, 'buffer', 'i32'], result: 'i32' },
    });
    lib.symbols.WSAStartup(0x0202, new Uint8Array(512));
    ws = lib.symbols;
  } catch {
    ws = null;
  }
  return ws;
}
/** Есть ли свой сокет (Windows и FFI). */
export const rawOk = () => !!winsock();

const IPPROTO_IP = 0, IP_TTL = 4, IPPROTO_TCP = 6, TCP_NODELAY = 1, MSG_OOB = 1;

/** sockaddr_in для ip:port; null — не адрес IPv4. */
function sockaddr(ip, port) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !(n >= 0 && n <= 255))) return null;
  const a = new Uint8Array(16);
  a[0] = 2;
  a[2] = port >> 8; a[3] = port & 0xff;
  a.set(parts, 4);
  return a;
}

/** TCP-соединение на своём сокете: read/write как у Deno.Conn плюс OOB и TTL. */
export class RawConn {
  constructor(s) { this.s = s; this.closed = false; this.ttl = 128; }

  /** Соединяется с ip:port (только IPv4); ms — тайм-аут соединения. */
  static async connect(ip, port, { ms = 10_000, bind = null } = {}) {
    const w = winsock();
    if (!w) throw new Error('свой сокет недоступен');
    const s = w.socket(2, 1, IPPROTO_TCP);        // AF_INET, SOCK_STREAM
    if (BigInt(s) === 0xFFFFFFFFFFFFFFFFn) throw new Error('не удалось создать сокет');   // INVALID_SOCKET
    const c = new RawConn(s);
    const addr = sockaddr(ip, port);
    if (!addr) { c.close(); throw new Error(`не адрес IPv4: ${ip}`); }
    // bind — свой адрес настоящего адаптера: Windows шлёт такие пакеты только
    // через адаптер с этим адресом (strong host), то есть мимо VPN-адаптера
    if (bind) {
      const local = sockaddr(bind, 0);
      if (!local || w.bind(s, local, 16) !== 0) { c.close(); throw new Error(`не удалось привязаться к адресу ${bind}`); }
    }
    // closesocket из основного потока прерывает зависший connect
    const timer = setTimeout(() => c.close(), ms);
    const t0 = performance.now();
    const r = await w.connect(s, addr, 16);
    clearTimeout(timer);
    if (r !== 0) {
      const timedOut = c.closed;
      c.close();
      throw new Error(timedOut ? `нет TCP-соединения с ${ip} за ${ms / 1000} с` : `TCP-соединение с ${ip} не удалось за ${Math.round(performance.now() - t0)} мс`);
    }
    c.opt(IPPROTO_TCP, TCP_NODELAY, 1);
    const v = new Int32Array(1), len = new Int32Array([4]);
    if (w.getsockopt(s, IPPROTO_IP, IP_TTL, v, len) === 0 && v[0] > 0) c.ttl = v[0];
    return c;
  }

  opt(level, name, val) { return !this.closed && ws.setsockopt(this.s, level, name, new Int32Array([val]), 4) === 0; }

  /** Как Deno.Conn.read: число байт или null — соединение закрыто. */
  async read(buf) {
    if (this.closed) return null;
    const n = await ws.recv(this.s, buf, buf.length, 0);
    return n > 0 ? n : null;
  }

  /** Отправляет всё; возвращает длину — подходит для writeAll. */
  async write(data) {
    let o = 0;
    while (o < data.length) {
      if (this.closed) throw new Error('соединение закрыто');
      const n = await ws.sendAsync(this.s, data.subarray(o), data.length - o, 0);
      if (n <= 0) throw new Error('сервер оборвал соединение');
      o += n;
    }
    return data.length;
  }

  /** Кусок плюс один срочный байт: сервер его выкинет, фильтр — нет. */
  sendOob(data) {
    const b = new Uint8Array(data.length + 1);
    b.set(data);
    b[data.length] = 0x61;
    if (this.closed || ws.send(this.s, b, b.length, MSG_OOB) !== b.length) throw new Error('не ушёл кусок с OOB');
  }

  /** Кусок с малым TTL: до сервера не дойдёт, система перепошлёт его сама. */
  async sendTtl(data, ttl, holdMs = 10) {
    if (!this.opt(IPPROTO_IP, IP_TTL, ttl)) throw new Error('не удалось сменить TTL');
    try {
      if (ws.send(this.s, data, data.length, 0) !== data.length) throw new Error('не ушёл кусок с малым TTL');
      await sleep(holdMs);                        // пусть пакет уйдёт со старым TTL
    } finally {
      this.opt(IPPROTO_IP, IP_TTL, this.ttl);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { ws.shutdown(this.s, 2); } catch {}
    try { ws.closesocket(this.s); } catch {}
  }
}

const oob = data => ({ data, oob: true });
const ttl1 = data => ({ data, ttl: 1 });
/** Режет как cutAt и помечает куски: marks — { смещение начала куска: oob | ttl1 }. */
function cutMark(data, points, marks) {
  let off = 0;
  return cutAt(data, points).map(p => { const f = marks[off]; off += p.length; return f ? f(p) : p; });
}

/**
 * Способы нарезки, от самого действенного по опыту ByeDPI в России.
 * Каждый получает ClientHello и место имени, отдаёт куски на отправку:
 * Uint8Array — обычный кусок, { data, oob } и { data, ttl } — приёмы своего
 * сокета (способы из RAW).
 */
export const STRATEGIES = {
  // Под именем Google (см. «Под именем Google» ниже): ClientHello не режется,
  // соединение с Google помощник открывает сам. Прочие сайты — простой трубой
  'front': b => [b],
  // ByeDPI «-o1 -s1+s»: первый байт со срочным байтом, имя разрезано после
  // первой буквы
  'oob+split': (b, sni) => cutMark(b, [1, sni.start + 1], { 0: oob }),
  // ByeDPI «--split 1+s --disorder 3+s»: две буквы имени уходят с TTL=1,
  // фильтр видит дыру, сервер получает их перепосылкой
  'disorder': (b, sni) => cutMark(b, [sni.start + 1, sni.start + 3], { [sni.start + 1]: ttl1 }),
  // ByeDPI «-o1 -r5+s -s25+s»: TLS-запись разрезана в имени, срочный байт
  // после первого, пакет разрезан дальше по имени (+5 — заголовок новой записи)
  'oob+tlsrec': (b, sni) => cutMark(splitRecord(b, [sni.start + 5]).data, [1, sni.start + 30], { 0: oob }),
  // ByeDPI «-d1 -s1+s»: первый байт с TTL=1, имя разрезано после первой буквы
  'disorder-1': (b, sni) => cutMark(b, [1, sni.start + 1], { 0: ttl1 }),

  // Имя разрезано и по TLS-записям, и по пакетам: каждая запись — свой пакет,
  // плюс первый байт отдельно
  'tlsrec+split': (b, sni) => {
    const { data, bounds } = splitRecord(b, [sni.start + 1]);
    return cutAt(data, [1, ...bounds]);
  },
  // Много пакетов по имени — как ByeDPI «-s1+s -s3+s -s6+s … -s30+s»
  // (рабочая строка для МТС, ntc.party, ноябрь 2026): фильтр, который
  // собирает два-три куска, на десятке сдаётся
  'multisplit': (b, sni) => cutAt(b, [1, ...MULTI.map(k => sni.start + k)]),
  // То же, и имя ещё и в двух TLS-записях
  'tlsrec+multisplit': (b, sni) => {
    const { data, bounds } = splitRecord(b, [sni.start + 1]);
    // после разреза записи байты за ним сдвинуты на 5 — заголовок второй записи
    return cutAt(data, [1, ...bounds, ...MULTI.map(k => sni.start + k + (k >= 1 ? 5 : 0))]);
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
/** Способы, которым нужен свой сокет (Windows). */
export const RAW = new Set(['oob+split', 'disorder', 'oob+tlsrec', 'disorder-1']);
/** Порядок перебора: способы своего сокета первыми, если он есть. */
export const ORDER = Object.keys(STRATEGIES).filter(s => !RAW.has(s) || rawOk());
/** Разрезы от начала имени для multisplit. */
const MULTI = [1, 3, 6, 9, 12, 15, 20, 30];

// ── Перехват на этом компьютере (с 2.18.3) ───────────────────────────────────
//
// VPN в режиме TUN (Happ, Hiddify, v2rayN, sing-box, Clash) часто пускает
// «исключённые» программы не мимо себя, а через свой TCP-стек с выходом
// напрямую; так же делают антивирусы с проверкой трафика. Такая программа
// принимает соединение сама и открывает новое: склеивает нарезку, шлёт
// пакеты со своим TTL и вставляет срочный байт в поток — у друга в России
// сервер Google отвечал на OOB алертом ProtocolVersion, а в Испании нет.
// Распознаём это на www.google.com (его фильтр не трогает):
//   TTL=1 — настоящий пакет умирает на первом роутере и уходит перепосылкой,
//           ответ опаздывает на ~0,3 с; пришёл без опоздания — его переслал
//           кто-то на этом компьютере;
//   OOB   — сервер выкинул срочный байт и ответил рукопожатием (0x16);
//           алерт (0x15) — байт доехал до сервера.
// Если так, пробуем привязать сокет к адресу настоящего адаптера: такие
// пакеты Windows шлёт только через него, мимо VPN-адаптера.

/** ClientHello, каким его шлёт Deno серверу name (ловим на 127.0.0.1). */
export async function captureHello(name) {
  const cap = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const tls = Deno.connect({ hostname: '127.0.0.1', port: cap.addr.port })
    .then(c => Deno.startTls(c, { hostname: name }))
    .then(t => t.handshake().finally(() => { try { t.close(); } catch {} }))
    .catch(() => {});
  try {
    const c = await withTimeout(cap.accept(), 3000, 'ClientHello не пойман');
    const buf = new Uint8Array(16384);
    const n = await c.read(buf);
    const hello = await readHello(c, buf.slice(0, n ?? 0));
    c.close();
    return hello;
  } finally {
    cap.close();
    await Promise.race([tls, sleep(500)]);
  }
}

/** Одна проба своим сокетом: hello обычным путём, с TTL=1 или с OOB. → { ok, ms, first, err } */
async function rawProbe(ip, hello, mode, bind, ms = 3000) {
  let c = null;
  try {
    c = await RawConn.connect(ip, 443, { ms, bind });
    const t0 = performance.now();
    if (mode === 'ttl') await c.sendTtl(hello, 1, 5);
    else if (mode === 'oob') { c.sendOob(hello.subarray(0, 1)); await c.write(hello.subarray(1)); }
    else await c.write(hello);
    const timer = setTimeout(() => c.close(), ms);
    const buf = new Uint8Array(4096);
    const n = await c.read(buf);
    clearTimeout(timer);
    return n ? { ok: true, ms: Math.round(performance.now() - t0), first: buf[0] } : { ok: false, err: `нет ответа за ${ms / 1000} с` };
  } catch (e) {
    return { ok: false, err: String(e?.message ?? e) };
  } finally {
    c?.close();
  }
}

/**
 * Проверяет путь своим сокетом (bind — адрес адаптера или null).
 * → { ok, ttl, oob, plain, ttlR, oobR }: ttl — TTL соблюдается, oob — срочный
 *   байт сервер выкинул; ok — оба приёма доходят как задуманы.
 */
export async function probePath(ip, hello, bind = null) {
  const plain = await rawProbe(ip, hello, 'plain', bind);
  if (!plain.ok) return { ok: false, plain };
  const ttlR = await rawProbe(ip, hello, 'ttl', bind);
  const oobR = await rawProbe(ip, hello, 'oob', bind);
  // перепосылка в Windows — не раньше ~200 мс; без опоздания — пакет переслал кто-то на этом компьютере
  const ttl = ttlR.ok && ttlR.ms - plain.ms > 150;
  const oob = oobR.ok && oobR.first === 0x16;
  return { ok: ttl && oob, ttl, oob, plain, ttlR, oobR };
}

/** Адреса настоящих адаптеров (не VPN, не петля, не APIPA), домашние сети первыми. */
export function physAddrs() {
  let list = [];
  try { list = Deno.networkInterfaces(); } catch {}
  const seen = new Set();
  return list
    .filter(i => i.family === 'IPv4' && !/^(127\.|169\.254\.|198\.1[89]\.|172\.19\.)/.test(i.address) && !VPN_IFACE.test(i.name))
    .filter(i => !seen.has(i.address) && seen.add(i.address))
    .sort((a, b) => Number(/^(192\.168|10\.)/.test(b.address)) - Number(/^(192\.168|10\.)/.test(a.address)))
    .map(i => ({ name: i.name, address: i.address }));
}

let routeP = null;
/**
 * Каким путём слать свой сокет: { bind, name, why }. bind null — обычным.
 * Узнаётся один раз (около секунды) и помнится до forgetRoute().
 */
export function rawRoute(log = () => {}) {
  if (!rawOk()) return Promise.resolve({ bind: null, why: 'своего сокета нет' });
  return routeP ??= (async () => {
    try {
      const ip = await resolve4('www.google.com');
      const hello = await captureHello('www.google.com');
      const def = await probePath(ip, hello);
      if (def.ok || !def.plain?.ok) return { bind: null, why: def.ok ? 'напрямую приёмы доходят' : 'проба не удалась' };
      for (const a of physAddrs()) {
        const r = await probePath(ip, hello, a.address);
        if (r.ok) {
          log(`🧩 обход: соединения пересобирает программа на этом компьютере (VPN или антивирус) — шлю через адаптер «${a.name}» (${a.address})`);
          return { bind: a.address, name: a.name, why: 'перехват на компьютере, адаптер его обходит' };
        }
      }
      log('🧩 обход: соединения пересобирает кто-то по пути (TTL или срочный байт не доходят как надо), обойти через адаптер не вышло');
      return { bind: null, why: 'перехват, адаптер не помог' };
    } catch (e) {
      return { bind: null, why: `проба не удалась: ${e?.message ?? e}` };
    }
  })();
}
/** Забыть выбранный путь — следующий раз проверить заново (сеть могла смениться). */
export function forgetRoute() { routeP = null; }

// ── Под именем Google (с 2.18.4) ─────────────────────────────────────────────
//
// Отчёт друга из России: TLS с именем www.youtube.com до адреса YouTube
// режется, а с именем www.google.com до того же адреса проходит. Серверы
// Google (и www.youtube.com, и кэши звука *.googlevideo.com) принимают
// соединение под любым именем, а нужный сайт выбирают по заголовку Host.
// Способ front: соединение с Google идёт под именем www.google.com, имени
// YouTube в нём нет вовсе — его не спасает никакая сборка пакетов фильтром.
// Сертификат сервера при этом проверяется по-настоящему: цепочка — как
// обычно, имя — по настоящему адресу (node:tls, checkServerIdentity).
//
// yt-dlp сам шифрует свой запрос, поэтому его TLS снимаем у себя: местный
// TLS-сервер на 127.0.0.1 с сертификатом ниже. Ключ открыт нарочно — он
// годится только для звена yt-dlp → помощник на этом же компьютере, а
// yt-dlp на этом звене сертификат не проверяет (--no-check-certificates,
// helper.mjs). Соединение помощника с Google проверяется, как сказано выше.

import tls from 'node:tls';

const FRONT_SNI = 'www.google.com';
/** Сайты Google, которые принимают соединение под чужим именем. */
const FRONT_HOSTS = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com|googlevideo\.com|google\.com|ytimg\.com|googleapis\.com|ggpht\.com|gstatic\.com)$/i;

/** Сертификат местного звена (самоподписанный, до 2126 года, имена Google и YouTube). */
export const LOCAL_CERT = `-----BEGIN CERTIFICATE-----
MIICZjCCAgygAwIBAgIUWq8HGwS7CM9Em7UxcQ+G2AhlP4QwCgYIKoZIzj0EAwIw
IjEgMB4GA1UEAwwXTGF6eSBNdXNpYyBsb2NhbCBieXBhc3MwIBcNMjYxMjA2MDQz
NTE1WhgPMjEyNjExMTIwNDM1MTVaMCIxIDAeBgNVBAMMF0xhenkgTXVzaWMgbG9j
YWwgYnlwYXNzMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEUd13dwtN//Tdxd2X
pfvpjpxzrQUJBcin/h/QuxuLsM3el09GMWE18bdfCxyCGm3sUTFW5LBTzlTbxYMQ
l9IJOaOCARwwggEYMB0GA1UdDgQWBBQuQyC8R/BIo4jR+Assc/JlLEsh7DAfBgNV
HSMEGDAWgBQuQyC8R/BIo4jR+Assc/JlLEsh7DCBxwYDVR0RBIG/MIG8ggt5b3V0
dWJlLmNvbYINKi55b3V0dWJlLmNvbYIRKi5nb29nbGV2aWRlby5jb22CCmdvb2ds
ZS5jb22CDCouZ29vZ2xlLmNvbYILKi55dGltZy5jb22CECouZ29vZ2xlYXBpcy5j
b22CCyouZ2dwaHQuY29tgg0qLmdzdGF0aWMuY29tghR5b3V0dWJlLW5vY29va2ll
LmNvbYIWKi55b3V0dWJlLW5vY29va2llLmNvbYIIeW91dHUuYmUwDAYDVR0TAQH/
BAIwADAKBggqhkjOPQQDAgNIADBFAiEAnKW+Wzjl2xiL+aM72aPtkKZZ6FZ+MGlM
d+PfvocovNoCIHW4OZbMI6LZFArLA0iIJ0oEuV/zyR1IH7rrWHiDHndm
-----END CERTIFICATE-----
`;
const LOCAL_KEY = ['-----BEGIN PRIVATE KEY-----',
  'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg/Xte5UbvbfqsFY+L',
  'MNMdk+vd/J/1G8+9JBrev9sptGGhRANCAARR3Xd3C03/9N3F3Zel++mOnHOtBQkF',
  'yKf+H9C7G4uwzd6XT0YxYTXxt18LHIIabexRMVbksFPOVNvFgxCX0gk5',
  '-----END PRIVATE KEY-----', ''].join('\n');

/** Адреса прокси способа front: yt-dlp через них — с --no-check-certificates. */
const mitmUrls = new Set();
export const mitm = url => !!url && mitmUrls.has(url);

/** TLS к ip:443 под именем FRONT_SNI; сертификат сверяется с host. → node-сокет. */
export function frontConnect(host, ip, ms) {
  return new Promise((res, rej) => {
    const s = tls.connect({
      host: ip, port: 443, servername: FRONT_SNI, ALPNProtocols: ['http/1.1'],
      // Сертификат на настоящий адрес (кэши звука: *.googlevideo.com) или на
      // имя, которым представились (www.youtube.com отдаёт сертификат
      // www.google.com) — и то и другое доказывает, что на том конце Google
      checkServerIdentity: (_name, cert) => tls.checkServerIdentity(host, cert) && tls.checkServerIdentity(FRONT_SNI, cert),
    });
    const t = setTimeout(() => { s.destroy(); rej(new Error(`нет ответа от ${host} под именем ${FRONT_SNI} за ${ms / 1000} с`)); }, ms);
    s.once('secureConnect', () => { clearTimeout(t); res(s); });
    s.once('error', e => { clearTimeout(t); rej(e); });
  });
}

/** Node-сокет в виде read/write/close, как у Deno.Conn (для pump и writeAll). */
function nodeConn(s) {
  let chunk = null, off = 0, done = false, wake = null;
  const poke = () => { const w = wake; wake = null; w?.(); };
  s.on('data', d => { chunk = d; off = 0; s.pause(); poke(); });
  for (const ev of ['end', 'close', 'error']) s.on(ev, () => { done = true; poke(); });
  return {
    async read(buf) {
      while (!chunk) {
        if (done) return null;
        await new Promise(r => (wake = r));
      }
      const n = Math.min(buf.length, chunk.length - off);
      buf.set(chunk.subarray(off, off + n));
      off += n;
      if (off >= chunk.length) { chunk = null; s.resume(); }
      return n;
    },
    write(data) {
      return new Promise((res, rej) => {
        if (s.destroyed) return rej(new Error('соединение закрыто'));
        s.write(Uint8Array.from(data), e => (e ? rej(e) : res(data.length)));
      });
    },
    close() { try { s.destroy(); } catch {} },
  };
}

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

// ── DNS через HTTPS ──────────────────────────────────────────────────────────
//
// С февраля 2026 youtube.com убран из национальной DNS России: DNS провайдера
// отвечает «такого имени нет» (или адресом заглушки), и до нарезки дело не
// доходит. Поэтому имена ищем сами — запросом DoH к публичным DNS по их IP
// (имя самого DNS тоже не нужно спрашивать у провайдера). Не ответил ни один —
// спрашиваем систему, как раньше.

const DOH = [
  { name: 'Cloudflare', url: n => `https://1.1.1.1/dns-query?name=${n}&type=A`, headers: { accept: 'application/dns-json' } },
  { name: 'Google', url: n => `https://8.8.8.8/resolve?name=${n}&type=A` },
  // AdGuard без фильтров; запасные адреса Cloudflare и Google — на случай,
  // если провайдер закрыл основные (8.8.8.8 по TCP закрывали летом 2026)
  { name: 'AdGuard', url: n => `https://94.140.14.140/resolve?name=${n}&type=A` },
  { name: 'Cloudflare 1.0.0.1', url: n => `https://1.0.0.1/dns-query?name=${n}&type=A`, headers: { accept: 'application/dns-json' } },
  { name: 'Google 8.8.4.4', url: n => `https://8.8.4.4/resolve?name=${n}&type=A` },
];
const dnsCache = new Map();

/** Адреса IPv4 через DoH: { ips, via } или ошибка. */
export async function dohA(host, { ms = 4000 } = {}) {
  const errs = [];
  for (const d of DOH) {
    try {
      const r = await fetch(d.url(encodeURIComponent(host)), { headers: d.headers ?? {}, signal: AbortSignal.timeout(ms) });
      const j = await r.json();
      const ans = (j.Answer ?? []).filter(a => a.type === 1);
      if (!ans.length) { errs.push(`${d.name}: нет адресов (Status ${j.Status})`); continue; }
      return { ips: ans.map(a => a.data), ttl: Math.min(...ans.map(a => a.TTL ?? 300)), via: d.name };
    } catch (e) {
      errs.push(`${d.name}: ${String(e?.message ?? e).split('\n')[0].slice(0, 80)}`);
    }
  }
  throw new Error(errs.join('; '));
}

/** Заглушки вместо адреса: так некоторые DNS отвечают на запрещённое имя. */
const bogus = ip => /^(0\.|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip);

async function resolve4(host) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return host;
  const hit = dnsCache.get(host);
  if (hit && hit.until > Date.now()) return hit.ip;
  // Только IPv4: по IPv6 серверы звука YouTube рвут соединение (см. helper.mjs)
  let ip = null;
  try {
    const r = await dohA(host);
    ip = r.ips.find(a => !bogus(a)) ?? null;
    if (ip) dnsCache.set(host, { ip, until: Date.now() + Math.max(60, Math.min(r.ttl, 600)) * 1000 });
  } catch {}
  if (!ip) try { ip = (await Deno.resolveDns(host, 'A')).find(a => !bogus(a)) ?? null; } catch {}
  return ip ?? host;
}

/** Обещание или ошибка msg через ms; опоздавшее соединение закрывается. */
function withTimeout(promise, ms, msg) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rej) => { timer = setTimeout(() => { promise.then(c => c?.close?.(), () => {}); rej(new Error(msg)); }, ms); }),
  ]).finally(() => clearTimeout(timer));
}

async function writeAll(conn, data) {
  let o = 0;
  while (o < data.length) o += await conn.write(data.subarray(o));
}

/**
 * Запускает прокси со способом strategy на 127.0.0.1 (порт выбирает система).
 * → { port, url, stats, close() }. stats: down — байт пришло; conns — соединений;
 *   empty — соединений, по которым не пришло ни байта (так выглядит обрыв
 *   фильтром на рукопожатии); errors; lastErr — последняя ошибка; hosts — куда ходили.
 * Пускает только на порт 443: помощнику больше ничего не нужно.
 */
export function startProxy(strategy, { log = () => {}, gapMs = 10, connect = null, connectMs = 10_000 } = {}) {
  const shape = STRATEGIES[strategy];
  if (!shape) throw new Error(`нет способа ${strategy}`);
  const raw = RAW.has(strategy);
  if (raw && !rawOk()) throw new Error(`способу ${strategy} нужен свой сокет Windows`);
  const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  // mute — соединения, которые прямо сейчас ждут первого байта от сервера
  const stats = { down: 0, conns: 0, empty: 0, mute: 0, errors: 0, lastErr: '', hosts: new Set() };
  const fail = (host, e) => { stats.errors++; stats.lastErr = `${host}: ${e?.message ?? e}`; };
  const open = new Set();
  const front = strategy === 'front';
  if (front) mitmUrls.add(`http://127.0.0.1:${listener.addr.port}`);
  // Местный TLS-сервер для front: соединения к нему ждут по своему порту
  let mitmL = null;
  const waiting = new Map();
  // Местный сервер мог принять соединение раньше, чем его начали ждать
  const early = new Map();
  function mitmListener() {
    if (mitmL) return mitmL;
    mitmL = Deno.listenTls({ hostname: '127.0.0.1', port: 0, cert: LOCAL_CERT, key: LOCAL_KEY });
    (async () => {
      try {
        for await (const c of mitmL) {
          const res = waiting.get(c.remoteAddr.port);
          const port = c.remoteAddr.port;
          if (res) { waiting.delete(port); res(c); continue; }
          early.set(port, c);
          setTimeout(() => { if (early.get(port) === c) { early.delete(port); try { c.close(); } catch {} } }, 5000);
        }
      } catch {}
    })();
    return mitmL;
  }

  async function serve(client) {
    let upstream = null, host = '?', got = 0, piped = false;
    open.add(client);
    try {
      const req = await readHead(client);
      const m = req && /^CONNECT ([^\s:]+):(\d+) HTTP\/1\.[01]$/i.exec(req.head.split('\r\n')[0]);
      if (!m || m[2] !== '443') {
        await writeAll(client, enc.encode('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'));
        return;
      }
      host = m[1];
      stats.hosts.add(host);
      const fronted = front && !connect && FRONT_HOSTS.test(host);
      try {
        // connect(host, raw) — подмена для самопроверки (tools/dpi-selftest.mjs)
        if (fronted) upstream = nodeConn(await frontConnect(host, await resolve4(host), connectMs));
        else if (connect) upstream = await connect(host, raw);
        else if (raw || (rawOk() && (await rawRoute(log)).bind)) {
          // свой сокет: для OOB и TTL, а при перехвате на компьютере — для всех способов, через настоящий адаптер
          upstream = await RawConn.connect(await resolve4(host), 443, { ms: connectMs, bind: (await rawRoute(log)).bind });
        } else upstream = await withTimeout(Deno.connect({ hostname: await resolve4(host), port: 443 }), connectMs, `нет TCP-соединения с ${host} за ${connectMs / 1000} с`);
      } catch (e) {
        fail(host, e);
        log(`🧩 обход: нет связи с ${host}: ${e.message ?? e}`);
        await writeAll(client, enc.encode('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'));
        return;
      }
      open.add(upstream);
      try { upstream.setNoDelay?.(true); } catch {}
      stats.conns++;
      await writeAll(client, enc.encode('HTTP/1.1 200 Connection Established\r\n\r\n'));

      const pump = async (from, to, count) => {
        const buf = new Uint8Array(65536);
        for (;;) {
          const n = await from.read(buf);
          if (n === null) return;
          if (count) { if (!got) stats.mute--; got += n; stats.down += n; }
          await writeAll(to, buf.subarray(0, n));
        }
      };

      if (fronted) {
        // TLS клиента (yt-dlp) снимаем у себя: туннель клиента — в местный
        // TLS-сервер, его расшифрованный поток — в соединение с Google
        const L = mitmListener();
        const inner = await Deno.connect({ hostname: '127.0.0.1', port: L.addr.port });
        open.add(inner);
        const port = inner.localAddr.port;
        const plainP = early.has(port) ? Promise.resolve(early.get(port)) : new Promise(res => waiting.set(port, res));
        early.delete(port);
        if (req.rest.length) await writeAll(inner, req.rest);
        const r1 = pump(client, inner, false).catch(() => {});
        const r2 = pump(inner, client, false).catch(() => {});
        const plain = await withTimeout(plainP, connectMs, 'клиент не начал TLS');
        open.add(plain);
        piped = true;
        stats.mute++;
        const up = pump(plain, upstream, false).catch(() => {});
        const down = pump(upstream, plain, true).catch(e => fail(host, e));
        try {
          await Promise.race([up, down, r1, r2]);
        } finally {
          for (const c of [inner, plain]) { open.delete(c); try { c.close(); } catch {} }
        }
        return;
      }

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
        const p = pieces[i];
        if (p instanceof Uint8Array) await writeAll(upstream, p);
        else if (p.oob) upstream.sendOob(p.data);
        else if (p.ttl) await upstream.sendTtl(p.data, p.ttl, gapMs);
      }

      // Дальше — просто труба в обе стороны (одна и та же для Deno.Conn и RawConn)
      piped = true;
      stats.mute++;
      const up = pump(client, upstream, false).catch(() => {});
      const down = pump(upstream, client, true).catch(e => fail(host, e));
      await Promise.race([up, down]);
    } catch (e) {
      fail(host, e);
    } finally {
      if (piped && !got) { stats.mute--; stats.empty++; if (!stats.lastErr) stats.lastErr = `${host}: сервер не ответил ни байтом`; }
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
      try { mitmL?.close(); } catch {}
      mitmUrls.delete(`http://127.0.0.1:${port}`);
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
  constructor({ store = null, log = () => {}, window = 12_000, minBytes = 512 * 1024, restMs = 10 * 60_000, gapMs = 10 } = {}) {
    Object.assign(this, { store, log, window, minBytes, restMs, gapMs });
    this.proxies = new Map();
    this.good = null;
    this.restUntil = 0;
    try { if (store) this.good = JSON.parse(Deno.readTextFileSync(store)).strategy ?? null; } catch {}
    if (!ORDER.includes(this.good)) this.good = null;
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
      if (got < this.minBytes) { slow = new Slow(`за ${this.window / 1000} с пришло ${Math.round(got / 1024)} КБ`); ac.abort(); }
    }, this.window);
    const before = { ...p.stats };
    try {
      const r = await run(p.url, ac.signal);
      if (slow) throw slow;
      return r;
    } catch (e) {
      const err = slow ?? e;
      // Что видел прокси: так по журналу понятно, фильтр рвёт рукопожатие или душит скорость
      const d = k => p.stats[k] - before[k];
      err.message = `${err.message ?? err} [соединений ${d('conns')}, без ответа ${d('empty')}, ошибок ${d('errors')}, пришло ${Math.round(d('down') / 1024)} КБ${p.stats.lastErr ? `; последнее: ${p.stats.lastErr}` : ''}]`;
      p.stats.lastErr = '';
      throw err;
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
    forgetRoute();                                // через отдых путь проверим заново: сеть могла смениться
    this.log(`🧩 обход: не помог ни один способ — качаю обычным путём, снова попробую через ${Math.round(this.restMs / 60000)} мин`);
    throw lastErr ?? new Error('обход не помог');
  }

  close() { for (const p of this.proxies.values()) p.close(); this.proxies.clear(); }
}

// ── Проверка: что именно не даёт (с 2.18.1) ──────────────────────────────────
//
// Кнопка «Проверить обход» в настройках модуля → /api/dpi/check помощника →
// сюда. Отчёт простым текстом: его пересылают тому, кто разбирается.

const VPN_IFACE = /tap|tun|wintun|wireguard|\bwg|amnezia|hiddify|sing|clash|v2ray|xray|outline|nekobox|happ|vpn|proton|nord|warp|zero ?tier|radmin|tailscale/i;

/** Тело ответа целиком или пока не выйдет время: { bytes, ms, status, err }. */
async function pull(url, { client, ms = 10_000, range = null } = {}) {
  const t0 = performance.now();
  let bytes = 0, status = 0;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { client, signal: ac.signal, headers: range ? { Range: `bytes=0-${range - 1}` } : {} });
    status = r.status;
    const rd = r.body?.getReader();
    while (rd) {
      const { done, value } = await rd.read();
      if (done) break;
      bytes += value.length;
    }
    return { bytes, status, ms: Math.round(performance.now() - t0), err: '' };
  } catch (e) {
    const err = ac.signal.aborted ? (bytes ? '' : `нет ответа за ${ms / 1000} с`) : String(e?.message ?? e).split('\n')[0].slice(0, 160);
    return { bytes, status, ms: Math.round(performance.now() - t0), err, cut: ac.signal.aborted };
  } finally {
    clearTimeout(timer);
  }
}

const short = e => String(e?.message ?? e).split('\n')[0].slice(0, 160);

/** TCP до ip:443: { ok, ms, err }. */
export async function tcpProbe(ip, ms, port = 443) {
  const t0 = performance.now();
  try {
    const c = await withTimeout(Deno.connect({ hostname: ip, port }), ms, `нет соединения за ${ms / 1000} с`);
    c.close();
    return { ok: true, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    return { ok: false, err: short(e) };
  }
}

/** TLS-рукопожатие с ip:443 под именем name: { ok, ms, err }. */
export async function tlsProbe(ip, name, ms, port = 443) {
  const t0 = performance.now();
  let conn = null, tls = null, dead = false;
  const work = (async () => {
    conn = await Deno.connect({ hostname: ip, port });
    if (dead) return conn.close();
    tls = await Deno.startTls(conn, { hostname: name });
    if (dead) return tls.close();
    await tls.handshake();
  })();
  try {
    await withTimeout(work, ms, `нет ответа за ${ms / 1000} с`);
    return { ok: true, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    return { ok: false, err: short(e) };
  } finally {
    dead = true;
    try { tls ? tls.close() : conn?.close(); } catch {}
  }
}

const speed = r => (r.ms ? `${Math.round(r.bytes / 1024 / (r.ms / 1000))} КБ/с` : '—');
const kb = n => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} МБ` : `${Math.round(n / 1024)} КБ`);

/**
 * Полная проверка. mediaUrl(proxyUrl|null) → ссылка на звук ролика с
 * googlevideo (через yt-dlp помощника) или ошибка. → текст отчёта.
 */
export async function check({ mediaUrl = null, log = () => {}, ms = 10_000, pageMs = 6_000 } = {}) {
  const lines = [];
  const out = s => { lines.push(s); log(`🧩 проверка: ${s}`); };
  out(`Lazy Music — проверка обхода замедления, ${new Date().toLocaleString('ru-RU')}`);
  const lad = Deno.env.get('LOCALAPPDATA');
  out(`Помощник: ${lad ? Deno.execPath().replace(lad, '%LOCALAPPDATA%') : Deno.execPath()}`);

  // Сеть: есть ли VPN и идёт ли через него помощник
  try {
    const names = [...new Set(Deno.networkInterfaces().filter(i => i.family === 'IPv4' && !i.address.startsWith('127.')).map(i => i.name))];
    out(`Сетевые адаптеры: ${names.map(n => (VPN_IFACE.test(n) ? `${n} (похоже на VPN)` : n)).join(', ') || 'нет'}`);
  } catch {}
  const trace = await fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(8000) })
    .then(r => r.text()).catch(e => `err=${e.message}`);
  const loc = /^loc=(\w+)/m.exec(trace)?.[1];
  out(loc
    ? `Помощник выходит в интернет из страны: ${loc}. Если это не ваша страна — помощник идёт через VPN, и исключение для него не сработало.`
    : `Страну выхода узнать не удалось: ${trace.slice(0, 120)}`);

  // DNS
  // Системный DNS (провайдера) и DoH: прокси обхода берёт адрес из DoH
  for (const host of ['www.youtube.com', 'redirector.googlevideo.com']) {
    let t0 = performance.now();
    try {
      const a = await Deno.resolveDns(host, 'A');
      out(`DNS провайдера, ${host}: ${a.slice(0, 3).join(', ')}${a.some(bogus) ? ' — это заглушка, а не адрес' : ''} (${Math.round(performance.now() - t0)} мс)`);
    } catch (e) {
      out(`DNS провайдера, ${host}: ошибка — ${e.message ?? e}`);
    }
    t0 = performance.now();
    try {
      const r = await dohA(host);
      out(`DNS через HTTPS (${r.via}), ${host}: ${r.ips.slice(0, 3).join(', ')} (${Math.round(performance.now() - t0)} мс)`);
    } catch (e) {
      out(`DNS через HTTPS, ${host}: не ответил ни один — ${e.message ?? e}`);
    }
  }

  // Где рвётся напрямую: TCP, TLS с именем YouTube, TLS с чужим именем на
  // тот же адрес. Так видно, режет фильтр по адресу, по имени или всё подряд
  out('');
  const ip = await resolve4('www.youtube.com');
  out(`Где рвётся напрямую (www.youtube.com, адрес ${ip}):`);
  const tcp = await tcpProbe(ip, pageMs);
  out(`  TCP-соединение: ${tcp.ok ? `есть, ${tcp.ms} мс` : tcp.err}`);
  // Сначала Google, потом YouTube: после попытки с именем YouTube фильтр,
  // бывает, на время режет к этому адресу всё — и Google показался бы закрытым
  let ytTls = null, ggTls = null, gg0 = null;
  if (tcp.ok) {
    const gip = await resolve4('www.google.com');
    gg0 = await tlsProbe(gip, 'www.google.com', pageMs);
    out(`  TLS с www.google.com (его адрес ${gip}): ${gg0.ok ? `есть, ${gg0.ms} мс` : gg0.err}`);
    ggTls = await tlsProbe(ip, 'www.google.com', pageMs);
    out(`  TLS с именем www.google.com на адрес YouTube: ${ggTls.ok ? `есть, ${ggTls.ms} мс` : ggTls.err}`);
    ytTls = await tlsProbe(ip, 'www.youtube.com', pageMs);
    out(`  TLS с именем www.youtube.com: ${ytTls.ok ? `есть, ${ytTls.ms} мс` : ytTls.err}`);
  }
  const where = !tcp.ok ? 'адрес закрыт целиком (блокировка по IP) — нарезка имени тут не поможет'
    : !ytTls.ok && ggTls.ok ? 'фильтр смотрит на имя сервера (SNI) — тут должен помочь способ «front» (под именем Google)'
    : !gg0.ok ? 'не проходит TLS даже к www.google.com — режется всё к Google. Если Google в браузере без VPN открывается, повторите проверку минут через 15, ничего не запуская: фильтр мог на время закрыть адреса после попыток к YouTube'
    : !ytTls.ok ? 'к адресу YouTube не проходит никакой TLS, а к Google проходит — фильтр режет по адресу, а не по имени'
    : 'напрямую рукопожатие проходит';
  out(`  → ${where}`);
  out(`Свой сокет Windows (способы с OOB и TTL): ${rawOk() ? 'есть' : 'нет — эти способы пропущены'}`);

  // Пересобирает ли соединения кто-то посередине (антивирус, VPN, прокси провайдера)
  if (rawOk()) {
    out('');
    try {
      const gip = await resolve4('www.google.com');
      const hello = await captureHello('www.google.com');
      out(`Пересобирает ли кто-то соединения (проба своим сокетом на www.google.com, ${gip}):`);
      const say = r => {
        if (!r.plain?.ok) return `проба не удалась — ${r.plain?.err ?? '?'}`;
        const t = r.ttlR.ok ? `TTL=1: ответ через ${r.ttlR.ms} мс против ${r.plain.ms} — ${r.ttl ? 'соблюдается' : 'не соблюдается'}` : `TTL=1: ${r.ttlR.err}`;
        const o = !r.oobR.ok ? r.oobR.err : r.oob ? 'сервер выкинул' : r.oobR.first === 0x15 ? 'доехал до сервера (алерт)' : `ответ 0x${r.oobR.first.toString(16)}`;
        return `${t}; срочный байт: ${o}`;
      };
      const d = await probePath(gip, hello);
      out(`  обычным путём: ${say(d)}`);
      let viaAdapter = null;
      if (d.plain?.ok && !d.ok) {
        for (const a of physAddrs()) {
          const r = await probePath(gip, hello, a.address);
          out(`  через адаптер «${a.name}» (${a.address}): ${say(r)}`);
          if (r.ok) { viaAdapter = a; break; }
        }
      }
      const exe = '%LOCALAPPDATA%\\lazy-music\\helper\\bin\\deno.exe';
      if (!d.plain?.ok) out('  → проверить не удалось');
      else if (d.ok) out('  → нет: приёмы с TTL и срочным байтом доходят как задуманы');
      else if (viaAdapter) out(`  → да, программа на этом компьютере (скорее всего VPN); через адаптер «${viaAdapter.name}» обход идёт мимо неё — помощник так и делает`);
      else if (!d.ttl) out(`  → да, программа на этом компьютере: пакеты за помощника пересылает она и склеивает нарезку. Чаще всего это антивирус с проверкой трафика (Kaspersky, ESET, Dr.Web, Avast) — добавьте ${exe} в его исключения с отметкой «не проверять сетевой трафик» (или выключите проверку защищённых соединений) и повторите проверку`);
      else out('  → да, но не на этом компьютере: TTL соблюдается, а срочный байт доезжает до сервера — похоже на прокси провайдера; способы с OOB тут не сработают');
      forgetRoute();
      const route = await rawRoute(log);
      out(`Обход шлёт свой сокет: ${route.bind ? `через адаптер «${route.name}» (${route.bind})` : 'обычным путём'} — ${route.why}`);
    } catch (e) {
      out(`Проверить перехват не удалось: ${e?.message ?? e}`);
    }
  }

  // youtube.com: напрямую и каждым способом
  const page = 'https://www.youtube.com/generate_204';
  const paths = [{ name: 'напрямую', client: undefined, proxy: null }];
  for (const s of ORDER) {
    const p = startProxy(s, { log });
    paths.push({ name: `способ «${s}»`, client: Deno.createHttpClient({ proxy: { url: p.url }, ...(mitm(p.url) ? { caCerts: [LOCAL_CERT] } : {}) }), proxy: p });
  }
  out('');
  out('youtube.com (короткий ответ):');
  for (const p of paths) {
    const r = await pull(page, { client: p.client, ms: pageMs });
    p.page = r;
    // Что видел прокси: соединился ли с сервером и ответил ли тот хоть байтом
    const st = p.proxy?.stats;
    const extra = st ? ` [соединений ${st.conns}, без ответа ${st.empty + st.mute}${st.errors ? `, ошибок ${st.errors}` : ''}${st.lastErr && !r.status ? `; ${st.lastErr}` : ''}]` : '';
    out(`  ${p.name}: ${r.status ? `${r.status} за ${r.ms} мс` : r.err}${extra}`);
  }

  // Звук с googlevideo — его фильтр и душит
  out('');
  let media = null, mediaErr = '';
  if (mediaUrl) {
    for (const p of [paths[0], ...paths.slice(1).filter(x => x.page.status)]) {
      try { media = await mediaUrl(p.proxy?.url ?? null); out(`Ссылка на звук получена (${p.name}).`); break; }
      catch (e) { mediaErr = String(e?.message ?? e).split('\n').pop().slice(0, 200); out(`Ссылка на звук (${p.name}): ${mediaErr}`); }
    }
  }
  if (media) {
    out('Скачивание звука с googlevideo (до 4 МБ, до 10 с):');
    for (const p of paths) {
      if (p.proxy && !p.page.status) { out(`  ${p.name}: пропущен — youtube.com через него не ответил`); continue; }
      const r = await pull(media, { client: p.client, ms, range: 4 * 1024 * 1024 });
      p.media = r;
      out(`  ${p.name}: ${r.err ? r.err : ''}${r.bytes ? `${r.err ? '; ' : ''}${kb(r.bytes)} за ${(r.ms / 1000).toFixed(1)} с — ${speed(r)}` : ''}${r.status && r.status >= 400 ? ` (HTTP ${r.status})` : ''}`);
    }
  } else {
    out('Скачивание звука проверить не удалось: нет ссылки.');
  }

  // Вывод
  out('');
  const rate = r => (r?.bytes && r.ms ? r.bytes / (r.ms / 1000) : 0);
  const direct = paths[0];
  const best = paths.slice(1).filter(p => p.media).sort((a, b) => rate(b.media) - rate(a.media))[0];
  if (media && rate(direct.media) > 300 * 1024) out('Вывод: напрямую звук качается быстро — замедления здесь нет (или помощник идёт через VPN).');
  else if (best && rate(best.media) > 300 * 1024) out(`Вывод: замедление есть, обход помогает — лучший ${best.name} (${speed(best.media)}).`);
  else if (media) out('Вывод: ни один способ не дал нормальной скорости — этому фильтру нарезки имени мало.');
  else if (!paths.some(p => p.page.status)) out(`Вывод: youtube.com не отвечает ни напрямую, ни через обход; напрямую — ${where}.`);
  else out('Вывод: youtube.com отвечает, но ссылку на звук получить не удалось — см. строки выше.');

  for (const p of paths) { try { p.client?.close(); } catch {} p.proxy?.close(); }
  return lines.join('\n');
}
