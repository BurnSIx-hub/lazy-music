// Самопроверка модуля без Foundry: заглушки вместо game/ui/foundry,
// настоящие файлы модуля. Запуск из папки модуля: node tools/selftest.mjs
const ROOT = new URL('../scripts/', import.meta.url).href;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── Заглушки ────────────────────────────────────────────────────────────────
const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k),
};
const notes = [];
globalThis.ui = { notifications: { info: m => notes.push(['info', m]), warn: m => notes.push(['warn', m]), error: m => notes.push(['error', m]) } };
const hooks = {};
globalThis.Hooks = {
  on: (n, f) => (hooks[n] ??= []).push(f),
  once: (n, f) => (hooks[n] ??= []).push(f),
  callAll: (n, ...a) => (hooks[n] ?? []).forEach(f => f(...a)),
};
const users = new Map([
  ['gm1', { id: 'gm1', name: 'Мастер', isGM: true, active: true }],
  ['agm', { id: 'agm', name: 'Помощник', isGM: true }],
  ['p1', { id: 'p1', name: 'Вася', isGM: false, active: true }],
  ['p2', { id: 'p2', name: 'Петя', isGM: false }],
]);
const emitted = [];
const settingVals = {};
const socketHandlers = [];
globalThis.game = {
  user: users.get('gm1'),
  users: { get: id => users.get(id), contents: [...users.values()] },
  modules: { get: () => ({ version: 'тест' }) },
  version: '13',
  system: { id: 'dnd5e' },
  world: { title: 'Тест' },
  i18n: { localize: k => k, format: (k, d) => `${k} ${JSON.stringify(d)}` },
  settings: { get: (ns, k) => (k === 'globalPlaylistVolume' ? 1 : settingVals[k] ?? null), set: async () => {}, register: () => {} },
  socket: { on: (n, f) => { if (n !== 'connect') socketHandlers.push(f); }, emit: (n, d) => emitted.push(d) },
};
let lastAudio = null, gmAudio = null;
const cacheFiles = [];
// Кэш до 2.12.0 — в папке модуля; помощник переносит его, но модуль читает и старое место
const oldCacheFiles = [];
class FakeAudio {
  constructor() { this.src = ''; this.currentTime = 0; this.duration = 200; this.volume = 1; this.paused = true; this.l = {}; lastAudio = this; }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  load() {}
  removeAttribute(a) { if (a === 'src') this.src = ''; }
  getAttribute(a) { return a === 'src' ? this.src || null : null; }
  addEventListener(e, f) { (this.l[e] ??= []).push(f); }
}
globalThis.Audio = FakeAudio;
globalThis.window = globalThis;
globalThis.HTMLElement = class {};
globalThis.location = { href: 'http://localhost:30000/game' };
globalThis.document = {
  getElementById: () => null,
  createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, remove() {} }),
  body: { appendChild() {} }, head: { appendChild() {} },
  querySelectorAll: () => [],
  addEventListener() {},
  hidden: false,
};
class AppV2 {
  constructor() { this.renders = 0; }
  render() { this.renders++; return this; }
  close() {}
  get rendered() { return true; }
}
globalThis.foundry = {
  applications: { api: { ApplicationV2: AppV2, HandlebarsApplicationMixin: B => class extends B {} }, apps: { FilePicker: { browse: async (src, dir) => {
    if (dir === 'lazy-music-cache') return { files: cacheFiles.map(id => `${dir}/${id}.m4a`) };
    if (!oldCacheFiles.length) throw new Error('нет папки');
    return { files: oldCacheFiles.map(id => `${dir}/${id}.m4a`) };
  } } } },
  utils: { mergeObject: Object.assign, escapeHTML: s => s },
};
let fetchImpl = async () => { throw new Error('нет сети'); };
globalThis.fetch = (...a) => fetchImpl(...a);

// ── Модуль ──────────────────────────────────────────────────────────────────
const { LMApp } = await import(ROOT + 'app.mjs');
const { LMSettings } = await import(ROOT + 'settings.mjs');
const { LMCache } = await import(ROOT + 'cache.mjs');
const { LMSocket } = await import(ROOT + 'socket.mjs');
const { LMHub } = await import(ROOT + 'hub.mjs');
const { PlayerReceiver } = await import(ROOT + 'player-receiver.mjs');

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? 'ок ' : 'ОШИБКА'} ${name}${extra ? ' — ' + extra : ''}`); };

const T = (id) => ({ id, title: id.toUpperCase(), artist: '', albumArt: '', source: 'youtube' });
const liked = ['a1', 'a2', 'a3', 'a4', 'a5'];
const battle = ['b1', 'b2', 'b3', 'b4'];
cacheFiles.push(...liked, ...battle, 's1', 's2', 's3', 'n0', 'n9', ...Array.from({ length: 30 }, (_, i) => `l${i}`));
oldCacheFiles.push('o1', 'a1');
await LMCache.refresh();
ok(LMCache.get('o1') === 'modules/lazy-music/cache/o1.m4a', 'кэш: трек со старого места найден');
ok(LMCache.get('a1') === 'lazy-music-cache/a1.m4a', 'кэш: новое место важнее старого');
oldCacheFiles.length = 0;
await LMCache.refresh();
ok(!LMCache.has('o1') && LMCache.has('a1'), 'кэш: старого места нет — новое читается');
// Имена с 2.16.0: «Исполнитель — Название [id]», адрес закодирован, как у Foundry
cacheFiles.push(encodeURIComponent('Кино — Кукушка [live] [dQw4w9WgXcQ]'), encodeURIComponent('Song [Remix]'));
await LMCache.refresh();
ok(LMCache.has('dQw4w9WgXcQ') && LMCache.get('dQw4w9WgXcQ').startsWith('lazy-music-cache/%D0'), 'кэш: трек под своим именем найден по коду');
ok(LMCache.has('Song [Remix]') && !LMCache.has('Remix'), 'кэш: [Remix] — не код');
const slow = LMCache.refresh();
LMCache.remember('dQw4w9WgXcQ', 'lazy-music-cache/new.m4a');
await slow;
ok(LMCache.get('dQw4w9WgXcQ') === 'lazy-music-cache/new.m4a', 'кэш: переименование во время обхода не теряется');
cacheFiles.length -= 2;
await LMCache.refresh();
settingVals.syncToPlayers = true;

const save = lists => LMSettings.quietly(() => LMSettings.saveCustomPlaylists(lists));
const fresh = () => save([
  { id: 'custom-a', name: 'Понравившаяся музыка', tracks: liked.map(T) },
  { id: 'custom-b', name: 'Бой', tracks: battle.map(T) },
]);
const mkApp = async () => {
  fresh();
  const app = new LMApp();
  LMApp._instance = app;
  app._refreshPlaylists();
  await app._loadPlaylist('custom-a');
  return app;
};
const play = async (app, i) => { await sleep(320); app._playFromView(i); };
const next = async app => { await sleep(320); app._next(); };
const syncFromPc = (app, lists) => { save(lists); app._afterLibrarySync({ added: 1, removed: 0 }); };

// 1. Поиск во время музыки
{
  const app = await mkApp();
  await play(app, 2);                    // a3
  app.searchMode = true; app.searchResults = ['s1', 's2', 's3'].map(T);
  await next(app);
  ok(app.track.id === 'a4', 'поиск во время трека не подменяет следующий', app.track.id);
  ok(app.searchMode && app.searchResults.length === 3, 'результаты поиска на месте');
  // Плейлист дальше 20-го трека: раньше музыка молча вставала
  const long = Array.from({ length: 30 }, (_, i) => `l${i}`);
  save([{ id: 'custom-l', name: 'Длинный', tracks: long.map(T) }]);
  app._refreshPlaylists(); await app._loadPlaylist('custom-l');
  await play(app, 25);
  app.searchMode = true; app.searchResults = ['s1', 's2'].map(T);
  await next(app);
  ok(app.track?.id === 'l26' && app.playing, 'длинный список + поиск: играет 27-й, а не тишина', app.track?.id);
}

// 1б. Перемешивание: следующий выбран заранее — его успевают скачать
{
  const app = await mkApp();
  app.shuffle = true;
  let ahead = 0, same = 0, notCurrent = 0;
  for (let k = 0; k < 20; k++) {
    await play(app, k % 5);
    const want = app._shuffleNext;
    if (Number.isInteger(want)) ahead++;
    if (want !== app.trackIdx) notCurrent++;
    await next(app);
    if (app.trackIdx === want) same++;
  }
  ok(ahead === 20 && same === 20, 'при перемешивании играет заранее выбранный', `${ahead}/${same}`);
  ok(notCurrent === 20, 'заранее выбранный — не тот, что играет');
}

// 2. Открыли другой плейлист
{
  const app = await mkApp();
  await play(app, 1);                    // a2
  await app._loadPlaylist('custom-b');
  await next(app);
  ok(app.track.id === 'a3', 'другой открытый плейлист не подменяет следующий', app.track.id);
  ok(app.tracks[0].id === 'b1', 'в окне при этом открыт «Бой»');
  // Нажали трек в «Бое» — очередь теперь оттуда
  await play(app, 0);
  await next(app);
  ok(app.track.id === 'b2', 'нажатый трек делает очередью открытый список', app.track.id);
}

// 3. Сводка: лайк с телефона в начало играющего списка
{
  const app = await mkApp();
  await play(app, 1);                    // a2
  syncFromPc(app, [{ id: 'custom-a', name: 'Понравившаяся музыка', tracks: ['n0', ...liked].map(T) }, { id: 'custom-b', name: 'Бой', tracks: battle.map(T) }]);
  ok(app.trackIdx === 2, 'номер играющего сдвинулся вместе с ним', String(app.trackIdx));
  await next(app);
  ok(app.track.id === 'a3', 'после лайка в начало трек не играет дважды', app.track.id);
  ok(app.tracks[0].id === 'n0', 'новый трек виден в открытом списке');
}

// 4. Сводка убрала сам играющий трек и трек перед ним
{
  const app = await mkApp();
  await play(app, 2);                    // a3
  syncFromPc(app, [{ id: 'custom-a', name: 'Понравившаяся музыка', tracks: ['a1', 'a4', 'a5'].map(T) }, { id: 'custom-b', name: 'Бой', tracks: battle.map(T) }]);
  await next(app);
  ok(app.track.id === 'a4', 'убрали играющий — дальше тот, что шёл за ним', app.track.id);
  // Убрали всё, что шло следом
  await play(app, 0);                    // a1 (очередь a1,a4,a5)
  syncFromPc(app, [{ id: 'custom-a', name: 'Понравившаяся музыка', tracks: ['a4'].map(T) }, { id: 'custom-b', name: 'Бой', tracks: battle.map(T) }]);
  await next(app);
  ok(app.track?.id === 'a4', 'убрали играющий и не все следующие — играет оставшийся', app.track?.id);
}

// 5. Играющий список переименовали на телефоне (здесь — новый id)
{
  const app = await mkApp();
  await play(app, 3);                    // a4
  syncFromPc(app, [{ id: 'custom-z', name: 'Любимое', tracks: liked.map(T) }, { id: 'custom-b', name: 'Бой', tracks: battle.map(T) }]);
  ok(app.playlist === null, 'исчезнувший список закрылся в окне');
  await next(app);
  ok(app.track?.id === 'a5' && app.playing, 'очередь доигрывает, музыка не встаёт', app.track?.id);
}

// 6. Сводка во время поиска
{
  const app = await mkApp();
  await play(app, 0);
  app.searchMode = true; app.searchResults = ['s1', 's2'].map(T);
  syncFromPc(app, [{ id: 'custom-a', name: 'Понравившаяся музыка', tracks: ['n9', ...liked].map(T) }, { id: 'custom-b', name: 'Бой', tracks: battle.map(T) }]);
  ok(app.searchMode && app.searchResults.map(t => t.id).join() === 's1,s2', 'сводка не сбрасывает поиск');
  ok(app.tracks[0].id === 'n9', 'а открытый список под поиском обновлён');
}

// 7. Удаление трека из играющего списка кнопкой здесь
{
  const app = await mkApp();
  await play(app, 3);                    // a4
  app._removeTrackFromCustom(0);         // убрали a1
  await next(app);
  ok(app.track.id === 'a5', 'удалили трек выше играющего — следующий верный', app.track.id);
}

// 8. «Назад» при закрытом окне: позиция берётся у плеера, а не из старого
//    значения. Аудио Мастера ловим через заглушку: последнее созданное
{
  const app = await mkApp();
  await play(app, 2);                    // a3
  gmAudio = lastAudio;
  app.position = 1;                      // окно было закрыто — значение старое
  lastAudio.currentTime = 50;            // а плеер ушёл на 50-ю секунду
  let seeked = null;
  app._seekTo = p => { seeked = p; };
  app._prev();
  ok(seeked === 0 && app.track.id === 'a3', '«назад» на 50-й секунде начинает трек заново');
  // Начало трека — «назад» уходит на прошлый
  lastAudio.currentTime = 1;
  await sleep(320);
  app._prev();
  ok(app.track.id === 'a2', '«назад» в начале трека — прошлый трек', app.track.id);
}

// 8½. Журнал: игрок сообщает Мастеру, что у него с музыкой
{
  const { LMLog } = await import(ROOT + 'log.mjs');
  const fire = (a, e) => (a.l[e] ?? []).forEach(f => f());
  const reports = () => emitted.filter(d => d.action === 'log').map(d => d.payload);
  game.user = users.get('p1');
  emitted.length = 0;
  PlayerReceiver.play({ videoId: 'x1', streamUrl: 'lazy-music-cache/x1.m4a', position: 12, title: 'X1' });
  const audio = lastAudio;
  fire(audio, 'loadedmetadata');
  await sleep(5);
  fire(audio, 'playing');
  const got = reports().find(r => r.k === 'got'), playing = reports().find(r => r.k === 'playing');
  ok(got?.a === 'play' && got.id === 'x1' && got.mode === 'stream' && got.pos === 12, 'игрок: «получил» с треком, способом и позицией');
  ok(playing?.id === 'x1' && typeof playing.ms === 'number' && playing.vol === 1, 'игрок: «заиграло» с задержкой и громкостью', JSON.stringify(playing));
  fire(audio, 'playing');
  ok(reports().filter(r => r.k === 'playing').length === 1, 'игрок: «заиграло» — раз на команду');
  // Автоплей заблокирован
  emitted.length = 0;
  const realPlay = FakeAudio.prototype.play;
  FakeAudio.prototype.play = function () { return Promise.reject(Object.assign(new Error('нет жеста'), { name: 'NotAllowedError' })); };
  PlayerReceiver.play({ videoId: 'x2', streamUrl: 'lazy-music-cache/x2.m4a' });
  fire(audio, 'loadedmetadata');
  await sleep(5);
  FakeAudio.prototype.play = realPlay;
  ok(reports().some(r => r.k === 'blocked' && r.err === 'NotAllowedError'), 'игрок: автоплей заблокирован — в журнал');
  ok(PlayerReceiver.status()?.id === 'x2', 'игрок: «где я в треке» знает трек');
  // Мастер: принял отчёт игрока, пишет своё, выгружает текстом
  game.user = users.get('gm1');
  LMLog._entries = [];
  LMLog.receive(users.get('p1'), { k: 'playing', id: 'x1', ms: 640, vol: 0.8, huge: 'я'.repeat(1000) });
  LMLog.add('track', { id: 'x1', title: 'X1', from: 'cache', sync: true });
  const e0 = LMLog._list()[0];
  ok(e0.u === 'Вася' && !e0.gm && e0.k === 'playing' && e0.huge.length === 300, 'Мастер: отчёт игрока в журнале, лишнее урезано');
  game.user = users.get('p1');
  LMLog.add('track', { id: 'чужое' });
  ok(LMLog._list().length === 2, 'игрок журнал не ведёт');
  game.user = users.get('gm1');
  const text = LMLog.text();
  ok(/Lazy Music тест · Foundry 13/.test(text) && /«Вася» \(игрок, в сети\)/.test(text), 'выгрузка: шапка с версиями и участниками');
  ok(/ Вася +playing +\{"id":"x1","ms":640/.test(text) && /★Мастер +track/.test(text), 'выгрузка: строки с именами', text.split('\n').slice(-3).join(' | '));
  LMLog._entries = [{ t: Date.now() - 4 * 24 * 3600e3, u: 'старое', k: 'x' }];
  LMLog.add('x');
  ok(LMLog._list().length === 1 && LMLog._list()[0].u === 'Мастер', 'записи старше трёх суток уходят');
  LMLog._entries = [];
  emitted.length = 0;
}

// 8¾. Игрок: файл ещё грузится, а уже пришли пауза или YouTube; автоплей
// заблокирован, Мастер поставил паузу — щелчок игрока звук не включает
{
  const fire = (a, e) => (a.l[e] ?? []).forEach(f => f());
  const doc = {};
  const { addEventListener: add0, removeEventListener: rm0 } = document;
  document.addEventListener = (e, f) => (doc[e] ??= []).push(f);
  document.removeEventListener = (e, f) => { doc[e] = (doc[e] ?? []).filter(x => x !== f); };
  const press = async e => { for (const f of [...(doc[e] ?? [])]) f(); await sleep(5); };
  game.user = users.get('p1');
  PlayerReceiver.play({ videoId: 'r1', streamUrl: 'lazy-music-cache/r1.m4a' }, { showBanner: false });
  const audio = lastAudio;
  PlayerReceiver.pause();
  fire(audio, 'loadedmetadata');
  await sleep(5);
  ok(audio.paused, 'игрок: пауза до загрузки файла — файл не заиграл');
  PlayerReceiver.play({ videoId: 'r2', streamUrl: 'lazy-music-cache/r2.m4a' }, { showBanner: false });
  globalThis.YT = { Player: class { constructor() {} } };
  PlayerReceiver.play({ videoId: 'r3', source: 'youtube' }, { showBanner: false });
  fire(audio, 'loadedmetadata');
  await sleep(5);
  ok(audio.paused, 'игрок: переключили на YouTube до загрузки файла — файл не заиграл');
  delete globalThis.YT;
  const realPlay = FakeAudio.prototype.play;
  FakeAudio.prototype.play = function () { return Promise.reject(Object.assign(new Error('нет жеста'), { name: 'NotAllowedError' })); };
  PlayerReceiver.play({ videoId: 'r4', streamUrl: 'lazy-music-cache/r4.m4a' }, { showBanner: false });
  fire(audio, 'loadedmetadata');
  await sleep(5);
  FakeAudio.prototype.play = realPlay;
  await press('click');
  ok(!audio.paused && !(doc.keydown ?? []).length, 'игрок: щелчок запускает заблокированное, ожидание клавиши снято');
  audio.paused = true;
  FakeAudio.prototype.play = function () { return Promise.reject(Object.assign(new Error('нет жеста'), { name: 'NotAllowedError' })); };
  PlayerReceiver.play({ videoId: 'r5', streamUrl: 'lazy-music-cache/r5.m4a' }, { showBanner: false });
  fire(audio, 'loadedmetadata');
  await sleep(5);
  FakeAudio.prototype.play = realPlay;
  PlayerReceiver.pause();
  await press('keydown'); await press('click');
  ok(audio.paused, 'игрок: Мастер поставил паузу — клавиша и щелчок звук не включают');
  PlayerReceiver.stop();
  document.addEventListener = add0; document.removeEventListener = rm0;
  game.user = users.get('gm1');
  emitted.length = 0;
}

// 8⅞. Игрок: место и пауза переживают загрузку, громкость Мастера — с командой,
// петля глушит прежний трек, YouTube встаёт по последнему желанию Мастера
{
  const fire = (a, e) => (a.l[e] ?? []).forEach(f => f());
  game.user = users.get('p1');
  const file = (id, more = {}) => ({ videoId: id, streamUrl: `lazy-music-cache/${id}.m4a`, ...more });
  const go = (p, o = {}) => PlayerReceiver.play(p, { showBanner: false, ...o });
  go(file('t1', { position: 10, gmVolume: 0.4 }));
  const audio = lastAudio;
  PlayerReceiver.seek(77);
  ok(audio.currentTime !== 77, 'игрок: перемотка, пока грузится, прежний трек не трогает');
  fire(audio, 'loadedmetadata'); await sleep(5);
  ok(Math.abs(audio.currentTime - 77) < 1 && Math.abs(audio.volume - 0.4) < 1e-6, 'игрок: открывшись, встал на перемотанное место, громкость Мастера — из команды', `${audio.currentTime} ${audio.volume}`);
  go(file('t2', { position: 30 }));
  await sleep(300);
  fire(audio, 'loadedmetadata'); await sleep(5);
  ok(audio.currentTime > 30.2 && audio.currentTime < 31, 'игрок: пока файл грузился, трек ушёл вперёд — догоняет', String(audio.currentTime));
  go(file('t3')); await sleep(200);
  fire(audio, 'loadedmetadata'); await sleep(5);
  ok(audio.currentTime === 0, 'игрок: начало трека при загрузке не проглатывается');
  // Петля: прежний замолкает сразу, даже если сам был петлёй; сторож снят
  audio.src = 'blob:прежняя'; audio.paused = false;
  let ready; fetchImpl = () => new Promise(r => { ready = r; });
  go(file('t4', { loop: { lead: 0, intro: 0, body: 44100 } }));
  ok(audio.paused && !PlayerReceiver._watchdogInterval && PlayerReceiver.looping(), 'игрок: петля готовится — прежний молчит, сторож его не поднимет');
  PlayerReceiver.stop();
  ok(!PlayerReceiver.looping(), 'игрок: «стоп» — петли нет');
  fetchImpl = async () => { throw new Error('нет сети'); };
  // Файл не открылся — один раз переспросить Мастера
  go(file('t5')); emitted.length = 0;
  fire(audio, 'error'); fire(audio, 'error'); await sleep(1600);
  ok(emitted.filter(d => d.action === 'state-request').length === 1, 'игрок: файл не открылся — переспросил Мастера один раз');
  // YouTube: пока плеер грузился, пришли другой трек, перемотка и пауза
  const said = [];
  let ev;
  globalThis.YT = { Player: class {
    constructor(_, o) { ev = o.events; ev.me = this; }
    setVolume() {} getPlayerState() { return this.st ?? -1; }
    playVideo() { said.push('play'); } stopVideo() { said.push('stop'); } seekTo(p) { said.push(`seek ${p}`); }
    loadVideoById(a) { said.push(`load ${a.videoId} ${a.startSeconds}`); } cueVideoById(a) { said.push(`cue ${a.videoId} ${a.startSeconds}`); }
  } };
  const { PlayerReceiver: PR } = await import(ROOT + 'player-receiver.mjs?yt');
  const yt = (id, position = 0) => PR.play({ videoId: id, source: 'youtube', position }, { showBanner: false });
  yt('y1'); yt('y2', 5); PR.seek(40); PR.pause();
  ev.onReady({ target: ev.me });
  ok(said.join() === 'cue y2 40', 'YouTube: открылся на последнем треке, месте и на паузе', said.join());
  ev.me.st = 5; said.length = 0; PR.seek(50);
  ok(said.join() === 'cue y2 50', 'YouTube: перемотка на паузе ролик не запускает', said.join());
  said.length = 0; yt('y3', 7);
  ok(said[0] === 'load y3 7' && !!PR._watchdogInterval, 'YouTube: следующий ролик — тоже под сторожем', said.join());
  ev.onError({ data: 150 });
  ok(!PR._watchdogInterval, 'YouTube: ролик запрещён — сторож его не дёргает');
  PR.stop(); said.length = 0;
  ev.onReady({ target: ev.me });
  ok(said.join() === 'stop', 'YouTube: «стоп» до готовности — сам не заиграет');
  delete globalThis.YT;
  PR.stop(); PlayerReceiver.stop(); PlayerReceiver.setGMVolume(1);
  game.user = users.get('gm1');
  emitted.length = 0;
}

// 9. Сокет: второй Мастер слушает, ведущий — нет
{
  const got = [];
  PlayerReceiver.play = p => got.push(p);
  let asked = [];
  let leading = false;
  LMSocket.init({ onStateRequest: id => asked.push(id), isLeading: () => leading });
  const deliver = async (data, from = data.senderId) => { for (const h of socketHandlers) h(data, from); await sleep(30); };

  game.user = users.get('agm');
  await deliver({ action: 'play', payload: { id: 'x' }, senderId: 'gm1' });
  ok(got.length === 1, 'помощник Мастера слышит музыку Мастера');
  leading = true; game.user = users.get('gm1');
  await deliver({ action: 'play', payload: { id: 'y' }, senderId: 'agm' });
  ok(got.length === 1, 'ведущий Мастер чужих команд не слушает');
  game.user = users.get('p1');
  await deliver({ action: 'play', payload: { id: 'z' }, senderId: 'p2' });
  ok(got.length === 1, 'команда от игрока не проходит');
  await deliver({ action: 'play', payload: { id: 'w' }, senderId: 'gm1' });
  ok(got.length === 2, 'игрок слышит Мастера');
  await deliver({ action: 'play', payload: { id: 'v' }, senderId: 'gm1' }, 'p2');
  ok(got.length === 2, 'игрок, вписавший id Мастера, не проходит');
  await deliver({ action: 'play', payload: {}, senderId: 'p1' });
  ok(got.length === 2, 'своё сообщение не исполняется');
  game.user = users.get('gm1');
  await deliver({ action: 'state-request', senderId: 'p1' });
  await deliver({ action: 'state-request', senderId: 'agm' });
  ok(asked.join() === 'p1,agm', 'Мастер отвечает и игроку, и второму Мастеру', asked.join());
  game.user = users.get('p1');
  await deliver({ action: 'state-request', senderId: 'p2' });
  ok(asked.length === 2, 'игрок на вопросы не отвечает');

  // Мастер перезагрузил страницу: петля у игроков замолкает, трек — доигрывает
  let stopped = 0, circle = true;
  const { stop: stop0, looping: looping0 } = PlayerReceiver;
  PlayerReceiver.stop = () => stopped++; PlayerReceiver.looping = () => circle;
  await deliver({ action: 'play', payload: { id: 'x' }, senderId: 'gm1' });
  await deliver({ action: 'gone', senderId: 'agm' });
  ok(stopped === 0, 'ушёл другой Мастер — петля играет');
  circle = false; await deliver({ action: 'gone', senderId: 'gm1' });
  ok(stopped === 0, 'ушёл ведущий, играет обычный трек — доиграет');
  circle = true; await deliver({ action: 'gone', senderId: 'gm1' });
  ok(stopped === 1, 'ушёл ведущий — петля замолчала');
  PlayerReceiver.stop = stop0; PlayerReceiver.looping = looping0;

  // Мастер без своего трека не отвечает «ничего не играет»
  game.user = users.get('gm1');
  const app = new LMApp();
  emitted.length = 0;
  app.syncStateToPlayer('p1');
  ok(emitted.length === 0, 'Мастер с пустым окном молчит');
  app.track = T('a1');
  app.syncStateToPlayer('p1');
  ok(emitted.length === 1 && emitted[0].targetId === 'p1', 'Мастер с треком отвечает');
}

// 10. Сводка с ПК: часы, повтор после занятости, порядок названий
{
  game.user = users.get('gm1');
  fresh();
  let calls = 0;
  fetchImpl = async () => { calls++; throw new Error('отказ'); };
  await LMHub._tick('тест');
  ok(!LMHub.online && LMHub._timer?._idleTimeout === 5 * 60_000, 'нет приложения — следующий раз через 5 минут', String(LMHub._timer?._idleTimeout));

  const lib = () => ({
    playlists: LMSettings.getCustomPlaylists().map(p => ({ name: p.name, tracks: p.tracks.map(t => ({ id: t.id, title: t.title, artist: t.artist, art: '' })) })),
    names: { a1: 'Первый', b1: 'Бой-1' },
  });
  LMSettings.quietly(() => LMSettings.setTrackNames({ b1: 'Бой-1', a1: 'Первый' })); // другой порядок
  let release;
  fetchImpl = async () => {
    calls++;
    await new Promise(r => (release = r));
    return { ok: true, status: 200, json: async () => ({ app: 'lazy-music', version: 2, rev: 7, library: lib() }) };
  };
  calls = 0;
  const first = LMHub._tick('тест');
  await sleep(10);
  const second = await LMHub.sync('во время');
  ok(second === false && LMHub._again, 'вторая сводка во время первой — помечена на повтор');
  let synced = 0;
  Hooks.on('lazyMusicLibrarySynced', () => synced++);
  release(); await first;
  ok(LMHub.online && LMHub._timer?._idleTimeout === 60_000, 'приложение ответило — снова раз в минуту');
  ok(synced === 0, 'те же названия в другом порядке — не правка', String(synced));
  await sleep(2200);
  ok(calls === 2, 'повтор после занятости прошёл', String(calls));
  release?.();
  await sleep(50);
  clearTimeout(LMHub._timer); clearTimeout(LMHub._soon);
}

// 11. Журнал через сокет: отчёт игрока доходит до Мастера, рассылка Мастера пишется
{
  const { LMLog } = await import(ROOT + 'log.mjs');
  const deliver = async (data, from = data.senderId) => { for (const h of socketHandlers) h(data, from); await sleep(30); };
  game.user = users.get('gm1');
  LMLog._entries = [];
  await deliver({ action: 'log', payload: { k: 'error', id: 'x1', mode: 'stream', code: 4 }, senderId: 'p1' });
  ok(LMLog._list().some(e => e.u === 'Вася' && e.k === 'error' && e.code === 4), 'сокет: отчёт игрока — в журнал Мастера');
  game.user = users.get('p1');
  await deliver({ action: 'log', payload: { k: 'error' }, senderId: 'p2' });
  game.user = users.get('gm1');
  ok(LMLog._list().length === 1, 'сокет: игрок чужие отчёты не пишет');
  LMSocket.emit('play', { videoId: 'x1', streamUrl: 'lazy-music-cache/x1.m4a', position: 3.4 });
  LMSocket.emit('gmvol', { vol: 0.5 });
  const sends = LMLog._list().filter(e => e.k === 'send');
  ok(sends.length === 1 && sends[0].a === 'play' && sends[0].to === 'всем' && sends[0].mode === 'stream' && sends[0].pos === 3, 'рассылка Мастера — в журнал, громкость — нет', JSON.stringify(sends));
  LMLog._entries = [];
}

// 12. Ровная громкость: замер по BS.1770 и поправка трека
{
  const { integratedLoudness, LMLoudness, TARGET } = await import(ROOT + 'loudness.mjs');
  const rate = 48000, n = rate * 5;
  const sine = (amp) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * 997 * i / rate));
  const full = sine(1);
  ok(Math.abs(integratedLoudness([full, full], rate)) < 0.05, 'громкость: синус 0 dBFS в двух каналах — 0 LUFS');
  ok(Math.abs(integratedLoudness([sine(0.1), sine(0.1)], rate) + 20) < 0.05, 'громкость: −20 дБ — −20 LUFS');
  ok(integratedLoudness([new Float32Array(n), new Float32Array(n)], rate) === null, 'громкость: тишина — не мерится');
  LMLoudness._pending = { loud: { l: TARGET + 10 }, quiet: { l: TARGET - 6 }, bad: { l: null } };
  ok(Math.abs(LMLoudness.gainDb('loud') + 10) < 1e-9 && LMLoudness.gainDb('quiet') === 0 && LMLoudness.gainDb('bad') === 0,
    'громкость: громкий притихает до общего уровня, тихий и незамеренный — как есть');
  LMLoudness.adjust('loud', -1);
  ok(Math.abs(LMLoudness.gainDb('loud') + 12) < 1e-9 && LMLoudness.known('loud') && !LMLoudness.known('new'), 'громкость: «тише» — ещё на шаг');
  clearTimeout(LMLoudness._timer); LMLoudness._pending = null;
}

// 13. Одинаковые имена своих списков: второй переименовывается, а не теряется
{
  game.user = users.get('gm1');
  save([
    { id: 'custom-a', name: 'Бой', tracks: ['a1'].map(T) },
    { id: 'custom-b', name: ' бой ', tracks: ['b1', 'b2'].map(T) },
    { id: 'custom-c', name: '', tracks: [] },
  ]);
  const names = LMSettings.getCustomPlaylists().map(p => p.name);
  ok(names.join('|') === 'Бой|бой (2)|LAZYMUSIC.NewCustomPlaylist', 'одноимённый список получил «(2)», пустое имя — обычное', names.join('|'));
  ok(LMSettings.getCustomPlaylists()[1].tracks.length === 2, 'треки второго на месте');
  ok(LMSettings._uniqueName('Лучшее (2024)', new Set(['лучшее'])) === 'Лучшее (2024)', 'свободное имя с годом в скобках не трогаем');
  ok(LMSettings.createCustomPlaylist('БОЙ').name === 'БОЙ (3)', 'новый список с занятым именем — с номером');
  ok(LMSettings.findCustomByName(' бой (2) ')?.id === 'custom-b', 'поиск списка по имени без регистра');
  ok(new Set(LMHub.snapshot().playlists.map(p => p.name.toLowerCase())).size === 4, 'в сводку уходят разные имена');
}

// 14. Хранилище не читается — не пусто: сырое отложено, сводка молчит
{
  localStorage.setItem('lazy-music-custom-playlists', '{битое');
  ok(LMSettings.getCustomPlaylists().length === 0 && LMSettings.broken, 'битое хранилище помечено');
  ok(localStorage.getItem('lazy-music-custom-playlists-bad') === '{битое', 'сырое отложено в -bad');
  let calls = 0;
  fetchImpl = async () => { calls++; throw new Error('не должно'); };
  ok(await LMHub.sync('тест') === false && calls === 0, 'с битым хранилищем сводки нет');
  LMSettings.broken = false;
  localStorage.removeItem('lazy-music-custom-playlists-bad');
}

// 14½. Хранилище битое, и первое чтение — в самой сводке (как после
// перезагрузки): пустое на ПК не уходит, следующая сводка — как в первый раз
{
  LMSettings.broken = false;
  localStorage.setItem('lazy-music-custom-playlists', '{битое');
  localStorage.setItem('lazy-music-hub-applied', '4');
  let calls = 0;
  fetchImpl = async () => { calls++; throw new Error('не должно'); };
  ok(await LMHub.sync('тест') === false && calls === 0, 'битое при первом чтении — сводки нет');
  ok(localStorage.getItem('lazy-music-hub-applied') === '0', 'битое — следующая сводка без базы, центр только сложит');
  LMSettings.broken = false;
  localStorage.removeItem('lazy-music-custom-playlists-bad');
  localStorage.removeItem('lazy-music-custom-playlists');
}

// 15. Сводка уносит много разом — спросить; «Оставить» — свестись заново с нуля
{
  fresh();
  LMSettings.quietly(() => LMSettings.setTrackNames({}));
  localStorage.setItem('lazy-music-hub-applied', '7');
  localStorage.removeItem('lazy-music-backups');
  let sent = null, asked = 0, answer = false;
  const reply = lists => async (url, init) => {
    sent = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ app: 'lazy-music', version: 2, rev: 9, library: { playlists: lists, names: {} } }) };
  };
  LMHub.ask = async loss => { asked++; return answer; };
  fetchImpl = reply([]);
  await LMHub.sync('тест');
  ok(asked === 1 && LMSettings.getCustomPlaylists().length === 2, 'пустая библиотека с ПК — вопрос, списки на месте');
  ok(localStorage.getItem('lazy-music-hub-applied') === '0', '«Оставить» — следующая сводка как в первый раз');
  clearTimeout(LMHub._soon);
  await LMHub.sync('тест');
  ok(sent.applied === 0 && sent.library.playlists.length === 2, 'и уходят все свои списки, центр их только сложит');
  clearTimeout(LMHub._soon);
  answer = true;
  await LMHub.sync('тест');
  ok(LMSettings.getCustomPlaylists().length === 0 && LMSettings.backups().length === 1, '«Удалить» — удалено, копия отложена');
  const r = LMSettings.restoreBackup(0);
  ok(r?.lists === 2 && LMSettings.getCustomPlaylists().map(p => p.name).join() === 'Понравившаяся музыка,Бой', 'копия возвращает списки');
  clearTimeout(LMHub._soon);
  // Один трек — обычная правка, без вопроса
  asked = 0;
  fetchImpl = reply([
    { name: 'Понравившаяся музыка', tracks: liked.slice(1).map(id => ({ id, title: id.toUpperCase(), artist: '', art: '' })) },
    { name: 'Бой', tracks: battle.map(id => ({ id, title: id.toUpperCase(), artist: '', art: '' })) },
  ]);
  await LMHub.sync('тест');
  ok(asked === 0 && LMSettings.getCustomPlaylists()[0].tracks.length === 4, 'один убранный трек — без вопроса');
  // Сводка выключена в мире — к ПК не ходим
  settingVals.hubSync = false;
  let calls = 0;
  fetchImpl = async () => { calls++; throw new Error('не должно'); };
  ok(await LMHub.sync('тест') === false && calls === 0, 'выключено в мире — сводки нет');
  delete settingVals.hubSync;
  LMHub.ask = null;
  clearTimeout(LMHub._soon); clearTimeout(LMHub._timer);
}

// 16. Удаление списка кнопкой — только после «да»
{
  const app = await mkApp();
  let answer = false;
  app._phoneAsk = async () => answer;
  await app._delPlaylist('custom-b');
  ok(LMSettings.getCustomPlaylists().length === 2, '«нет» — список остался');
  answer = true;
  await app._delPlaylist('custom-b');
  ok(LMSettings.getCustomPlaylists().length === 1 && LMSettings.backups()[0].reason === 'delete', '«да» — удалён, копия отложена');
  clearTimeout(LMHub._soon);
}

// 17. Плеер Мастера: пауза и повтор шлют поправку громкости; конец прежнего
//     трека, пока новый качается, не листает дальше
{
  const app = await mkApp();
  await play(app, 0);
  await sleep(10);
  const { LMLoudness } = await import(ROOT + 'loudness.mjs');
  LMLoudness._pending = { a1: { l: -8 } };
  emitted.length = 0;
  app._togglePlay(); app._togglePlay();
  const resume = emitted.filter(d => d.action === 'play').pop()?.payload;
  ok(resume && Math.abs(resume.gain - LMLoudness.gain('a1')) < 1e-9 && resume.gain < 1, 'продолжение после паузы — с поправкой громкости', JSON.stringify(resume?.gain));
  app.repeat = true; emitted.length = 0;
  app._onAudioEnded();
  ok(emitted.find(d => d.action === 'play')?.payload.gain < 1, 'повтор трека — с поправкой громкости');
  app.repeat = false;
  LMLoudness._pending = null; clearTimeout(LMLoudness._timer);
  app._loadingId = 'a2';
  const was = app.trackIdx;
  app._onAudioEnded();
  ok(app.trackIdx === was, 'прежний доиграл, пока новый качается, — не листаем');
  app._loadingId = null;
}

// 17½. Мастер: пауза, «стоп» и другой трек, пока новый готовится
{
  const app = await mkApp();
  let give;
  fetchImpl = () => new Promise(r => { give = () => r({ ok: true, status: 200, json: async () => ({ ready: true, url: 'lazy-music-cache/new.m4a' }) }); });
  const start = async id => { app.track = T(id); app.playing = true; app._held = false; const p = app._playTrack(id); await sleep(5); return p; };
  await play(app, 0); await sleep(5);
  let done = (app.track = T('q1'), app.playing = true, app._playTrack('q1')); await sleep(5);
  ok(app._currentPlaybackPayload() === null && app._readPosition() === 0, 'трек качается — игроку не отдаём прежний файл под новым именем');
  emitted.length = 0;
  app._togglePlay();
  ok(!app.playing && gmAudio.paused && emitted.some(d => d.action === 'pause'), 'пауза во время загрузки: прежний замолк');
  give(); await done; await sleep(5);
  const st = emitted.find(d => d.action === 'state')?.payload.playback;
  ok(gmAudio.paused && st?.playing === false && st.track.videoId === 'q1' && !emitted.some(d => d.action === 'play'), 'и новый не заиграл — ни здесь, ни у игроков');
  app._togglePlay();
  ok(app.playing && !gmAudio.paused && emitted.at(-1).action === 'play' && emitted.at(-1).payload.gmVolume === app.gmVolume, '«играй» — пошёл, с громкостью Мастера');
  done = (app.track = T('q2'), app._playTrack('q2')); await sleep(5);
  app._stop(); emitted.length = 0; give(); await done;
  ok(!app.track && !emitted.length, '«стоп» во время загрузки — трек не вернулся');
  // Ошибка трека, а за секунду включили другой — его не перелистываем
  await play(app, 1); app._skippedIds = null; app.relayMode = false;
  app._onYTError({ data: 150 });
  await play(app, 3); await sleep(1000);
  ok(app.track.id === 'a4', 'ошибка прежнего трека не перелистывает включённый вручную', app.track.id);
  fetchImpl = async () => { throw new Error('нет сети'); };
}

// 17¾. Поиск: показывается последний, неудачный ничего не меняет
{
  const app = await mkApp();
  const { plain } = await import(ROOT + 'youtube-api.mjs');
  ok(plain('Don&#39;t &amp;amp; &quot;x&quot; &lt;3 &неизвестно;') === 'Don\'t &amp; "x" <3 &неизвестно;', 'поиск: названия без &#39;');
  await app._search('x');
  ok(!app.searchMode && app.tracks.length === 5, 'поиск не вышел — открытый список на месте');
  const answers = [];
  fetchImpl = () => new Promise(r => answers.push(id => r({ json: async () => ({ items: [{ id: { videoId: id }, snippet: { title: id, channelTitle: '' } }] }) })));
  const one = app._search('1'), two = app._search('2');
  answers[1]('new'); await two; answers[0]('old'); await one;
  ok(app.searchResults[0].id === 'new', 'поиск: опоздавший ответ прежнего не подменяет новый');
  app.searchMode = false; app.playlist = { id: 'pl' }; app.tracks = [];
  ok(app._getData().emptyText === 'LAZYMUSIC.PlaylistEmpty' && !app._getData().listLoading, 'пустой плейлист — «пуст», а не вечная загрузка');
  fetchImpl = async () => { throw new Error('нет сети'); };
}

// 18. YouTube просит «не бот»: Мастеру — подсказка про cookies (не чаще раза в 5 мин),
//     а пропуск трека объясняет, почему не скачался
{
  const app = await mkApp();
  const answer = body => async () => ({ ok: false, status: 502, json: async () => body });
  const tryPlay = async (id, body) => { fetchImpl = answer(body); app.track = T(id); notes.length = 0; await app._playTrack(id); };
  await tryPlay('zz1', { ready: false, error: 'x', bot: true, code: 'bot', cookies: null });
  ok(notes.some(n => n[1] === 'LAZYMUSIC.BotCheckNoCookies') && !notes.some(n => n[1].startsWith('LAZYMUSIC.CacheFailed')), 'не бот, cookies нет — подсказка вместо «не скачался»', JSON.stringify(notes));
  ok(app._botFailed === 'zz1', 'трек запомнен как не скачанный из-за проверки');
  await tryPlay('zz2', { ready: false, error: 'x', bot: true, code: 'bot', cookies: 30 });
  ok(!notes.some(n => n[1].startsWith('LAZYMUSIC.BotCheck')), 'повтор в течение 5 минут — без подсказки');
  const later = Date.now() + 6 * 60_000;
  ok(app._botNotice(30, later).startsWith('LAZYMUSIC.BotCheckOldCookies') && app._botNotice(30, later + 1000) === null, 'через 5 минут — снова; старые cookies названы');
  ok(app._botNotice(2, later + 7 * 60_000) === 'LAZYMUSIC.BotCheck' && app._botNotice(undefined, later + 14 * 60_000) === 'LAZYMUSIC.BotCheck', 'свежие cookies или старый помощник — общая подсказка');
  app.relayMode = false; app.queue = liked.map(T); app._skippedIds?.clear(); notes.length = 0;
  app._onYTError({ data: 150 });
  ok(notes.some(n => n[1].includes('ErrEmbedBot')), 'пропуск: «не дал скачать, а встраивать запрещено»', JSON.stringify(notes));
  app._errorHandling = false;
  await tryPlay('zz3', { ready: false, error: 'сеть' });
  ok(notes.some(n => n[1].startsWith('LAZYMUSIC.CacheFailed')) && app._botFailed === null, 'другая ошибка — прежнее «не скачался»');
  fetchImpl = async () => { throw new Error('нет сети'); };
  const helperSrc = () => app._relaySources()[0];
  ok(helperSrc().ensure('x').endsWith('&dpi=0'), 'обход выключен — помощник узнаёт dpi=0');
  settingVals.dpiBypass = true;
  ok(helperSrc().ensure('x').endsWith('&dpi=1') && helperSrc().prefetch('x').endsWith('&dpi=1'), 'обход включён — dpi=1 и в скачивании, и в предзагрузке');
  delete settingVals.dpiBypass;
}

// Правки «Мастерской» ПК: свой файл, петля, показ места
{
  const { LMEdits, loopAt, loopLength, tapeOf } = await import(ROOT + 'edits.mjs');
  const loop = { lead: 44100, intro: 88200, body: 441000 };
  cacheFiles.push(encodeURIComponent('Песня [dQw4w9WgXcQ].edit-abcd1234'), 'e1.edit-key55555');
  await LMCache.refresh();
  ok(!LMCache.has('dQw4w9WgXcQ') && !LMCache.has('e1') && !!LMCache.edit('dQw4w9WgXcQ', 'abcd1234'), 'правка: файл с ней — не обычный трек');
  let asked = null;
  fetchImpl = async () => { asked = 'спросил'; return { ok: false }; };
  localStorage.removeItem('lazy-music-edits');
  await LMEdits.fetch();
  ok(asked === null, 'правка: приложение ещё ничего не говорило — помощнику пустой список не шлём');
  fetchImpl = async (u, o) => { asked = [u, o?.body]; return { ok: true, json: async () => ({ urls: { 'a2~key12345': 'lazy-music-cache/a2.edit-key12345.mp3', 'a3~plain1234': 'lazy-music-cache/a3.edit-plain1234.mp3' } }) }; };
  await LMEdits.set({ a2: { key: 'key12345', ...loop }, a3: { key: 'plain1234', lead: 0, intro: 0, body: 0 }, плохая: { key: '../x', lead: 0, intro: 0, body: 0 } });
  ok(asked?.[0].endsWith('/api/edits') && asked[1] === '{"a2":"key12345","a3":"plain1234"}', 'правка: помощнику — список ключей, негодное отброшено', asked?.[1]);
  ok(LMEdits.ready('a2')?.loop?.body === 441000 && LMEdits.ready('a3')?.loop === null && !LMEdits.ready('a1'), 'правка: готова только у своих треков');
  LMEdits.set(undefined);
  ok(!!LMEdits.ready('a2'), 'правка: старое приложение о них молчит — остаются');
  ok(loopAt(5, loop) === 5 && loopAt(11.5, loop) === 1.5 && Math.abs(loopAt(1001.5, loop) - 1.5) < 1e-6 && loopLength(loop) === 11, 'петля: место показывается внутри круга');

  // Звук со сдвигом, как у MP3: после склейки круги должны совпасть
  const wave = i => Math.round(8000 * Math.sin(i * 0.05)) / 32767, shift = 1105, circle = 5000, intro = 3000;
  const src = i => (i < intro ? wave(i) : wave(intro + ((i - intro) % circle)));
  const ch = Float32Array.from({ length: intro + circle + 6000 }, (_, i) => (i < shift ? 0 : src(i - shift)));
  const blob = tapeOf({ length: ch.length, numberOfChannels: 1, getChannelData: () => ch }, { intro, body: circle });
  const head = new DataView(await blob.slice(0, 44).arrayBuffer());
  ok(head.getUint32(40, true) === blob.size - 44 && (blob.size - 44) / 4 / 44100 > 7000, 'петля: длина записи сходится, хватает на два часа');
  const s = new Int16Array(await blob.slice(44, 44 + (intro + circle * 3) * 4).arrayBuffer());
  let bad = 0;
  for (let i = shift; i < s.length / 2; i++) if (Math.abs(s[i * 2] / 32767 - src(i - shift)) > 1e-4) bad++;
  ok(!bad, 'петля: три круга подряд без сбоя на стыках', `расхождений ${bad}`);

  const app = new LMApp();
  LMApp._instance = app;
  // Мастер: игрокам уходит адрес MP3 и петля, а не склеенная запись
  fetchImpl = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
  globalThis.OfflineAudioContext = class { async decodeAudioData() { return { length: 600000, numberOfChannels: 1, getChannelData: () => new Float32Array(600000) }; } };
  emitted.length = 0;
  app.queue = [T('a2'), T('a1')]; app.trackIdx = 0; app.track = app.queue[0]; app.relayMode = false;
  await app._playTrack('a2');
  const sent = emitted.find(d => d.action === 'play')?.payload;
  ok(sent?.streamUrl === 'lazy-music-cache/a2.edit-key12345.mp3' && sent.loop?.body === 441000, 'правка: игрокам — файл и петля');
  await sleep(60);
  ok(app._loadingId === null && app._playPayload(3).loop?.body === 441000, 'правка: петля развернулась, продолжение — тоже с ней');
  app.playing = true;
  const late = app._currentPlaybackPayload();
  ok(late.track.loop?.body === 441000 && late.track.streamUrl.endsWith('.mp3'), 'правка: вошедшему посреди трека — тоже с петлёй');
  await app._playTrack('a1').catch(() => {});
  ok(app._loop === null, 'правка: следующий обычный трек — без петли');
  app.track = T('a2'); await app._playTrack('a2');
  ok(app._sound() === 'a2~key12345', 'правка: громкость меряется отдельно от исходного трека', app._sound());
  const { loopTape } = await import(ROOT + 'edits.mjs');
  ok(await loopTape('x', { lead: 0, intro: 0, body: 44100 * 3600 }).then(() => false, () => true), 'петля: часовая не разворачивается в памяти');
  delete globalThis.OfflineAudioContext;
  LMEdits.set({});
}

console.log(`\nитого: ${pass} ок, ${fail} ошибок`);
process.exit(fail ? 1 : 0);
