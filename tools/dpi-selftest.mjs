// Самопроверка обхода замедления (server/dpi.mjs). Помощник не запускает.
// Запуск из папки модуля:
//   server\bin\deno.exe run -A tools\dpi-selftest.mjs [--net] [--ytdlp <id>]
// --net   — ещё и настоящие запросы к YouTube через прокси каждым способом
// --ytdlp — скачать ролик yt-dlp через прокси во временную папку

import { findSni, splitRecord, STRATEGIES, ORDER, RAW, RawConn, rawOk, tcpProbe, tlsProbe, probePath, captureHello, physAddrs, rawRoute, frontConnect, LOCAL_CERT, mitm, startProxy, Bypass, netError, dohA } from '../server/dpi.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, name, extra = '') => { c ? pass++ : fail++; console.log(`${c ? 'ок ' : 'ОШИБКА'} ${name}${extra ? ' — ' + extra : ''}`); };
const enc = new TextEncoder(), dec = new TextDecoder();

// Один постоянный читатель на соединение: read, брошенный по тайм-ауту,
// съел бы следующие данные. readAll отдаёт, что пришло за ms
const taps = new WeakMap();
async function readAll(conn, ms = 400) {
  let q = taps.get(conn);
  if (!q) {
    q = [];
    taps.set(conn, q);
    (async () => {
      const buf = new Uint8Array(65536);
      try { while (true) { const r = await conn.read(buf); if (r === null) break; q.push(buf.slice(0, r)); } } catch {}
    })();
  }
  await sleep(ms);
  return q.splice(0);
}
// Куски способа: что получит сервер (срочный байт он выкинет, кусок с TTL=1 получит перепосылкой)
const data = ps => ps.map(p => (p instanceof Uint8Array ? p : p.data));
const join = cs => { const o = new Uint8Array(cs.reduce((n, c) => n + c.length, 0)); let p = 0; for (const c of cs) { o.set(c, p); p += c.length; } return o; };

// 1. Настоящий ClientHello: ловим, как его шлёт Deno (rustls) серверу www.youtube.com
const cap = Deno.listen({ hostname: '127.0.0.1', port: 0 });
const tls = Deno.connect({ hostname: '127.0.0.1', port: cap.addr.port })
  .then(c => Deno.startTls(c, { hostname: 'www.youtube.com' })).catch(() => null);
const capConn = await cap.accept();
const hello = join(await readAll(capConn));
capConn.close(); cap.close(); await Promise.race([tls, sleep(1000)]);
const sni = findSni(hello);
ok(sni && dec.decode(hello.subarray(sni.start, sni.start + sni.len)) === 'www.youtube.com', 'имя сервера найдено в ClientHello', JSON.stringify(sni));
ok(findSni(enc.encode('GET / HTTP/1.1\r\n\r\n')) === null, 'не TLS — имени нет');

/** Склеивает TLS-записи обратно: тело рукопожатия и сколько было записей. */
function unrecord(b) {
  const bodies = []; let p = 0, n = 0;
  while (p + 5 <= b.length) { const len = (b[p + 3] << 8) | b[p + 4]; bodies.push(b.subarray(p + 5, p + 5 + len)); p += 5 + len; n++; }
  return { body: join(bodies), n };
}
const origBody = hello.subarray(5, 5 + ((hello[3] << 8) | hello[4]));

// 2. Каждый способ: сервер получает то же рукопожатие, а имя целиком нигде не лежит
for (const s of ORDER) {
  const pieces = data(STRATEGIES[s](hello, sni));
  const all = join(pieces);
  const { body, n } = unrecord(all);
  const same = body.length === origBody.length && body.every((x, i) => x === origBody[i]);
  const name = 'www.youtube.com';
  const piecesWithName = pieces.filter(p => dec.decode(p, { stream: false }).includes(name)).length;
  const recs = []; { let p = 0; while (p + 5 <= all.length) { const len = (all[p + 3] << 8) | all[p + 4]; recs.push(all.subarray(p + 5, p + 5 + len)); p += 5 + len; } }
  const recWithName = recs.filter(r => dec.decode(r).includes(name)).length;
  const hidden = s.startsWith('tlsrec') ? recWithName === 0 : piecesWithName === 0 || s === 'split-1' || s === 'front';
  ok(same && hidden, `способ «${s}»: рукопожатие то же, имя разрезано`, `записей ${n}, кусков ${pieces.length}`);
}

// 3. Прокси: CONNECT, нарезка доходит до «сервера», ответ идёт обратно
for (const s of ORDER) {
  const srv = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const proxy = startProxy(s, { connect: (_h, raw) => (raw ? RawConn.connect('127.0.0.1', srv.addr.port) : Deno.connect({ hostname: '127.0.0.1', port: srv.addr.port })), gapMs: 30 });
  const c = await Deno.connect({ hostname: '127.0.0.1', port: proxy.port });
  await c.write(enc.encode('CONNECT www.youtube.com:443 HTTP/1.1\r\nHost: www.youtube.com:443\r\n\r\n'));
  const head = dec.decode(join(await readAll(c, 300)));
  await c.write(hello);
  const up = await srv.accept();
  const got = await readAll(up, 700);
  await up.write(enc.encode('pong'));
  const back = dec.decode(join(await readAll(c, 300)));
  const expect = join(data(STRATEGIES[s](hello, sni)));
  const recv = join(got);
  ok(head.startsWith('HTTP/1.1 200') && recv.length === expect.length && recv.every((x, i) => x === expect[i]) && back === 'pong',
    `прокси «${s}»: туда нарезано, обратно целиком`, `пакетов у сервера ${got.length}; head=${JSON.stringify(head.slice(0,20))} recv=${recv.length}/${expect.length} back=${back}`);
  ok(proxy.stats.down === 4, `прокси «${s}»: считает пришедшее`);
  c.close(); up.close(); srv.close(); proxy.close();
}
{
  const proxy = startProxy('tlsrec');
  const c = await Deno.connect({ hostname: '127.0.0.1', port: proxy.port });
  await c.write(enc.encode('CONNECT example.com:25 HTTP/1.1\r\n\r\n'));
  ok(dec.decode(join(await readAll(c, 300))).startsWith('HTTP/1.1 403'), 'прокси: не 443 — отказ');
  c.close(); proxy.close();
}

// 3¼. Свой сокет Windows: способы с OOB и TTL есть и стоят первыми
ok(rawOk() && ORDER[0] === 'front' && ORDER.slice(1, 1 + RAW.size).every(s => RAW.has(s)), 'свой сокет есть, его способы — сразу за front', ORDER.join(', '));
{
  const srv = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const c = await RawConn.connect('127.0.0.1', srv.addr.port);
  const up = await srv.accept();
  c.sendOob(enc.encode('ab'));
  await sleep(30);
  await c.sendTtl(enc.encode('cd'), 1);
  await c.write(enc.encode('ef'));
  const got = dec.decode(join(await readAll(up, 300)));
  await up.write(enc.encode('xyz'));
  const buf = new Uint8Array(16);
  const n = await c.read(buf);
  ok(got === 'abcdef' && dec.decode(buf.subarray(0, n)) === 'xyz', 'свой сокет: срочный байт сервер выкинул, кусок с TTL дошёл, ответ читается', JSON.stringify(got));
  ok(c.ttl > 1, 'свой сокет: обычный TTL прочитан', String(c.ttl));
  c.close(); c.close();
  ok((await readAll(up, 200)).length === 0, 'свой сокет: двойное закрытие не роняет');
  up.close(); srv.close();
  const closed = Deno.listen({ hostname: '127.0.0.1', port: 0 }); const port = closed.addr.port; closed.close();
  let e1 = null; try { await RawConn.connect('127.0.0.1', port, { ms: 3000 }); } catch (e) { e1 = e; }
  ok(e1 && /не удалось/.test(e1.message), 'свой сокет: закрытый порт — ошибка', e1?.message);
  const t0 = performance.now(); let e2 = null;
  try { await RawConn.connect('10.255.255.1', 443, { ms: 700 }); } catch (e) { e2 = e; }
  const dt = performance.now() - t0;
  ok(e2 && /нет TCP-соединения/.test(e2.message) && dt < 2000, 'свой сокет: тайм-аут соединения', `${e2?.message} за ${Math.round(dt)} мс`);
}

// 3⅓. Проверка «где рвётся» не виснет, когда сервер молчит (так у ТСПУ)
{
  let t0 = performance.now();
  const t = await tcpProbe('10.255.255.1', 700);
  ok(!t.ok && /нет соединения/.test(t.err) && performance.now() - t0 < 1500, 'TCP в пустоту — «нет соединения» по тайм-ауту', t.err);
  const srv = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const held = [];
  (async () => { try { for await (const c of srv) held.push(c); } catch {} })();
  t0 = performance.now();
  const r = await tlsProbe('127.0.0.1', 'www.youtube.com', 700, srv.addr.port);
  ok(!r.ok && /нет ответа/.test(r.err) && performance.now() - t0 < 1500, 'TLS к молчащему серверу — «нет ответа» по тайм-ауту', r.err);
  const tc = await tcpProbe('127.0.0.1', 700, srv.addr.port);
  ok(tc.ok, 'TCP к живому порту — есть', JSON.stringify(tc));
  for (const c of held) try { c.close(); } catch {}
  srv.close();
}

// 3½. Сервер принял соединение и молчит — прокси считает его «без ответа»
{
  const srv = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const proxy = startProxy('tlsrec', { connect: () => Deno.connect({ hostname: '127.0.0.1', port: srv.addr.port }) });
  const c = await Deno.connect({ hostname: '127.0.0.1', port: proxy.port });
  await c.write(enc.encode('CONNECT www.youtube.com:443 HTTP/1.1\r\n\r\n'));
  await readAll(c, 200);
  await c.write(hello);
  const up = await srv.accept();
  await readAll(up, 200);
  ok(proxy.stats.mute === 1 && proxy.stats.empty === 0, 'сервер молчит — соединение видно как «ждёт ответа»', JSON.stringify({ mute: proxy.stats.mute }));
  up.close();
  await readAll(c, 300);
  ok(proxy.stats.mute === 0 && proxy.stats.empty === 1 && /не ответил/.test(proxy.stats.lastErr), 'молчащий сервер — «без ответа»', JSON.stringify({ empty: proxy.stats.empty, last: proxy.stats.lastErr }));
  c.close(); srv.close(); proxy.close();
}

// 4. Перебор: медленные способы обрываются сторожем, удачный запоминается
{
  const store = await Deno.makeTempFile({ suffix: '.json' });
  await Deno.remove(store);
  const logs = [];
  const b = new Bypass({ store, window: 150, minBytes: 1, restMs: 60_000, log: m => logs.push(m) });
  const goodName = 'split-sni';
  const urlOf = s => b.proxy(s).url;
  const tried = [];
  const run = (url, signal) => new Promise((res, rej) => {
    const s = ORDER.find(n => urlOf(n) === url);
    tried.push(s);
    if (s === goodName) return setTimeout(() => res('файл'), 20);
    signal.addEventListener('abort', () => rej(new Error('aborted')));
  });
  const r = await b.run(run);
  ok(r === 'файл' && tried.join() === ORDER.slice(0, ORDER.indexOf(goodName) + 1).join(), 'перебор дошёл до рабочего способа', tried.join());
  ok(JSON.parse(Deno.readTextFileSync(store)).strategy === goodName, 'рабочий способ записан в файл');
  const b2 = new Bypass({ store, window: 150, minBytes: 1 });
  ok(b2.good === goodName && b2.knownUrl(), 'после перезапуска начинает с него');
  tried.length = 0;
  await b.run(run);
  ok(tried.join() === goodName, 'второй трек — сразу рабочим способом');

  tried.length = 0;
  let threw = null;
  try { await b.run(async url => { tried.push(url); throw new Error('ERROR: [youtube] x: Video unavailable'); }); } catch (e) { threw = e; }
  ok(threw && tried.length === 1 && !b.resting(), 'ролик недоступен — другие способы не пробуются');
  tried.length = 0; threw = null;
  try { await b.run(async url => { tried.push(url); throw Object.assign(new Error('не бот'), { bot: true }); }, { bad: e => e.bot }); } catch (e) { threw = e; }
  ok(threw?.bot && tried.length === 1, '«не бот» — сразу наверх, без перебора');
  ok(!netError(new Error('ERROR: unable to download video data: HTTP Error 403: Forbidden')) && netError(new Error('Read timed out.')), 'ответ сервера 403 — не беда связи, обрыв по времени — беда');

  tried.length = 0; threw = null;
  try { await b.run(async url => { tried.push(url); throw new Error('Connection reset by peer'); }); } catch (e) { threw = e; }
  ok(threw && tried.length === ORDER.length && b.resting(), 'ни один не помог — обход отдыхает', `попыток ${tried.length}`);
  ok(/соединений \d+, без ответа \d+/.test(threw?.message), 'в ошибке — что видел прокси', threw?.message);
  let rested = null;
  try { await b.run(async () => 'x'); } catch (e) { rested = e; }
  ok(rested && b.knownUrl() === null, 'пока отдыхает — не пробует и не даёт прокси радио');
  b.close(); b2.close();
  await Deno.remove(store).catch(() => {});
  ok(logs.some(l => l.includes(`работает способ «${goodName}»`)), 'в журнал пишется рабочий способ');
}

// 5. По желанию — настоящий YouTube через каждый способ
if (Deno.args.includes('--net')) {
  for (const h of ['www.youtube.com', 'rr1---sn-4g5e6nzz.googlevideo.com']) {
    let r = null, err = '';
    try { r = await dohA(h); } catch (e) { err = e.message; }
    ok(r?.ips?.length > 0, `DNS через HTTPS: ${h}`, r ? `${r.via}: ${r.ips.slice(0, 2).join(', ')}` : err);
  }
  for (const s of ORDER) {
    const proxy = startProxy(s);
    const client = Deno.createHttpClient({ proxy: { url: proxy.url }, ...(mitm(proxy.url) ? { caCerts: [LOCAL_CERT] } : {}) });
    let status = 0, err = '';
    const t0 = performance.now();
    try {
      const r = await fetch('https://www.youtube.com/generate_204', { client, signal: AbortSignal.timeout(15000) });
      status = r.status; await r.body?.cancel();
    } catch (e) { err = e.message; }
    ok(status === 204, `YouTube через «${s}»`, `${status || err} за ${Math.round(performance.now() - t0)} мс`);
    client.close(); proxy.close();
  }
}

// 5½. По желанию — распознавание перехвата: «антивирус» (ретранслятор на
// 127.0.0.1, сам принимает соединение и открывает своё) пересылает пакет с
// TTL=1 без опоздания; настоящий путь и путь через адаптер — с опозданием
if (Deno.args.includes('--net')) {
  const gip = (await dohA('www.google.com')).ips[0];
  const gh = await captureHello('www.google.com');
  ok(findSni(gh) !== null, 'ClientHello для www.google.com пойман');
  const relay = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  (async () => { try { for await (const c of relay) (async () => {
    const u = await Deno.connect({ hostname: gip, port: 443 });
    c.readable.pipeTo(u.writable).catch(() => {}); u.readable.pipeTo(c.writable).catch(() => {});
  })(); } catch {} })();
  const orig = RawConn.connect;
  RawConn.connect = (ip, port, o) => (ip === 'RELAY' ? orig('127.0.0.1', relay.addr.port, o) : orig(ip, port, o));
  const r = await probePath('RELAY', gh);
  RawConn.connect = orig;
  relay.close();
  ok(r.plain?.ok && !r.ttl && !r.ok, 'перехват на компьютере распознан: TTL=1 пришёл без опоздания', `обычный ${r.plain?.ms} мс, TTL=1 ${r.ttlR?.ms} мс`);
  const d = await probePath(gip, gh);
  ok(d.ok, 'настоящий путь: TTL соблюдается, срочный байт выкинут', `обычный ${d.plain?.ms} мс, TTL=1 ${d.ttlR?.ms} мс`);
  const a = physAddrs()[0];
  const b = a ? await probePath(gip, gh, a.address) : null;
  ok(b?.ok, 'путь через адаптер (привязка сокета) работает', a ? `${a.name} ${a.address}` : 'адаптеров нет');
  const route = await rawRoute();
  ok(route.bind === null, 'без перехвата обход идёт обычным путём', route.why);
}

// 5¾. По желанию — способ front: под именем Google, сертификат проверяется
if (Deno.args.includes('--net')) {
  const p = startProxy('front');
  ok(mitm(p.url), 'front: адрес прокси помечен для --no-check-certificates');
  const client = Deno.createHttpClient({ proxy: { url: p.url }, caCerts: [LOCAL_CERT] });
  let st = 0, err = '';
  try { const r = await fetch('https://www.youtube.com/generate_204', { client, signal: AbortSignal.timeout(15000) }); st = r.status; await r.body?.cancel(); } catch (e) { err = e.message; }
  ok(st === 204 && p.stats.conns === 1, 'front: YouTube отвечает под именем Google', st || err);
  client.close(); p.close();
  ok(!mitm(p.url), 'front: после закрытия пометка снята');
  // Чужой сервер с настоящим сертификатом на своё имя (1.1.1.1 отдаёт свой на любое имя) — должен быть отвергнут
  const other = '1.1.1.1';
  let bad = null;
  try { const sock = await frontConnect('www.youtube.com', other, 8000); sock.destroy(); } catch (e) { bad = e; }
  ok(bad, 'front: чужой сервер отвергнут (сертификат не Google)', String(bad?.message ?? 'ПРИНЯТ').slice(0, 120));
  const yip = (await dohA('www.youtube.com')).ips[0];
  let good = null, gErr = '';
  try { good = await frontConnect('www.youtube.com', yip, 8000); } catch (e) { gErr = e.message; }
  ok(good, 'front: настоящий Google принят', gErr);
  good?.destroy();
}

// 6. По желанию — yt-dlp качает ролик через прокси
const yi = Deno.args.indexOf('--ytdlp');
if (yi >= 0) {
  const id = Deno.args[yi + 1];
  const dir = await Deno.makeTempDir();
  const bin = new URL('../server/bin/', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
  const proxy = startProxy(ORDER[0]);
  const t0 = performance.now();
  const out = await new Deno.Command(`${bin}yt-dlp.exe`, {
    args: ['-f', 'bestaudio[ext=m4a]/bestaudio', '--no-playlist', '-q', '--no-warnings', '--force-ipv4', '--proxy', proxy.url, ...(mitm(proxy.url) ? ['--no-check-certificates'] : []),
      '--extractor-args', 'youtube:player_client=visionos', '-o', `${dir}/%(id)s.%(ext)s`, `https://www.youtube.com/watch?v=${id}`],
    env: { PATH: `${bin};${Deno.env.get('PATH') ?? ''}` }, stdout: 'piped', stderr: 'piped',
  }).output();
  const files = [...Deno.readDirSync(dir)].map(e => `${e.name} ${Math.round(Deno.statSync(`${dir}/${e.name}`).size / 1024)} КБ`);
  ok(out.success && files.length === 1, `yt-dlp через «${ORDER[0]}»`, `${files.join() || dec.decode(out.stderr).trim().split('\n').pop()} за ${Math.round(performance.now() - t0)} мс, через прокси ${Math.round(proxy.stats.down / 1024)} КБ, соединений ${proxy.stats.conns}`);
  proxy.close();
  await Deno.remove(dir, { recursive: true }).catch(() => {});
}

console.log(`\nитого: ${pass} ок, ${fail} ошибок`);
Deno.exit(fail ? 1 : 0);
