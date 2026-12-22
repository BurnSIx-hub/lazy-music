/**
 * Lazy Music — GM Application (Foundry v14, ApplicationV2)
 */

import { LMSettings }   from './settings.mjs';
import { YouTubeAPI }   from './youtube-api.mjs';
import { LMSocket }     from './socket.mjs';
import { LMMini }       from './mini-player.mjs';
import { LMCache }      from './cache.mjs';
import { LMOffline }    from './offline.mjs';
import { LMPhone }      from './phone.mjs';
import { PlayerReceiver } from './player-receiver.mjs';
import { LMLog }        from './log.mjs';
import { startRadio, cancelRadio } from './radio.mjs';
import { LMLoudness, measureUrl } from './loudness.mjs';
import { LMEdits, loopTape, loopAt, loopLength } from './edits.mjs';

const MODULE_ID = 'lazy-music';

// Локализация: строки в lang/ru.json и lang/en.json (ключи LAZYMUSIC.*)
const L  = (k)    => game.i18n.localize(`LAZYMUSIC.${k}`);

// Поиск по плейлисту — как на ПК и телефоне: строка появляется, когда
// листать уже долго, слова ищутся без регистра, диакритики и «ё/е»
const FIND_FROM = 10;
const fold = s => String(s ?? '').toLowerCase().normalize('NFKD').replace(/\p{M}+/gu, '').replace(/ё/g, 'е');
function findMatches(t, query) {
  const want = fold(query).trim().split(/\s+/).filter(Boolean);
  if (!want.length) return true;
  const hay = fold(`${t.displayTitle ?? ''} ${t.title ?? ''} ${t.artist ?? ''}`);
  return want.every(w => hay.includes(w));
}
const LF = (k, d) => game.i18n.format(`LAZYMUSIC.${k}`, d);

// Статический плеер — один на сессию
let _ytPlayer    = null;
let _ytReady     = false;
let _ytCallbacks = [];

function getYTPlayer() { return _ytPlayer; }

// HTML5-аудио GM для треков, идущих через наш сервер (обход ошибки 150)
let _gmAudio = null;

function getGMAudio() {
  if (!_gmAudio) {
    _gmAudio = new Audio();
    _gmAudio.preload = 'auto';
    _gmAudio.addEventListener('ended',   () => LMApp._instance?._onAudioEnded());
    _gmAudio.addEventListener('playing', () => LMApp._instance?._onAudioPlaying());
    _gmAudio.addEventListener('pause',   () => LMApp._instance?._onAudioPaused());
    _gmAudio.addEventListener('error',   () => LMApp._instance?._onAudioError());
  }
  return _gmAudio;
}

function initGMYTPlayer(onReady) {
  // Плеер уже готов — вызываем сразу
  if (_ytReady && _ytPlayer) {
    onReady?.(_ytPlayer);
    return;
  }

  // Плеер создаётся, ставим в очередь
  if (onReady) _ytCallbacks.push(onReady);

  // Уже создаём — ждём
  if (document.getElementById('lm-yt-gm')) return;

  // Создаём контейнер
  const d = document.createElement('div');
  d.id = 'lm-yt-gm';
  // ВАЖНО: минимальный размер должен быть > 0 и visible
  // иначе YouTube считает embed невидимым и блокирует autoplay
  d.style.cssText = 'position:fixed;width:1px;height:1px;bottom:0;left:0;clip:rect(0,0,0,0);pointer-events:none;';
  document.body.appendChild(d);

  const create = () => {
    if (_ytPlayer) return;
    _ytPlayer = new YT.Player('lm-yt-gm', {
      height: '2', width: '2',
      // Не передаём videoId при инициализации — это вызывает ошибки
      playerVars: {
        autoplay: 0,
        controls: 0,
        disablekb: 1,
        fs: 0,
        rel: 0,
        modestbranding: 1
      },
      events: {
        onReady: () => {
          _ytReady = true;
          console.log('Lazy Music | GM YT Player ready');
          _ytCallbacks.forEach(cb => cb(_ytPlayer));
          _ytCallbacks = [];
        },
        onStateChange: (e) => LMApp._instance?._onYTState(e),
        onError:       (e) => LMApp._instance?._onYTError(e)
      }
    });
  };

  const loadAPI = () => {
    if (!document.getElementById('yt-iframe-api')) {
      const s = document.createElement('script');
      s.id = 'yt-iframe-api';
      s.src = 'https://www.youtube.com/iframe_api';
      document.head.appendChild(s);
    }
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => { prev?.(); create(); };
  };

  if (window.YT?.Player) create(); else loadAPI();
}

// ── Определяем базовый класс в зависимости от версии Foundry ─────────────────
const AppBase = foundry.applications?.api?.ApplicationV2 ?? Application;
const HandlebarsApp = foundry.applications?.api?.HandlebarsApplicationMixin?.(AppBase) ?? AppBase;

export class LMApp extends HandlebarsApp {
  constructor(options = {}) {
    super(options);
    this.playlists    = [];
    this.playlist     = null;
    this.tracks       = [];
    this.searchResults = [];
    this.searchMode   = false;
    // Набранное в поиске по плейлисту — своё у каждого плейлиста
    this._finds       = new Map();
    this.track        = null;
    this.playing      = false;
    // volume берётся из game.settings 'core.globalPlaylistVolume' напрямую
    this.shuffle      = false;
    this.repeat       = false;
    // Очередь — то, что играет, отдельно от открытого в окне (tracks и
    // searchResults): поиск или другой плейлист, открытые посреди трека,
    // не подменяют следующий. trackIdx — номер в очереди
    this.queue        = [];
    this.queueFrom    = null; // id плейлиста, из которого очередь; null — из поиска
    this.trackIdx     = 0;
    this.position     = 0;
    this.duration     = 0;
    this.seeking      = false;
    this._progressInterval = null;
    this._playLock    = false;
    this.gmVolume     = parseFloat(localStorage.getItem('lm-gm-vol') ?? '1');
    // Радио по треку (radio.mjs): название затравки, пока его список открыт
    // на месте поиска; null — открыто другое
    this.radioView    = null;
    this.relayMode    = false; // true — текущий трек играет через наш сервер, не через YT-iframe
    this._helperAlive = null;  // null — ещё не проверяли
    this._playSeq     = 0;     // номер запуска: ответ прежнего запуска уже никому не нужен
    this._downloading = false; // выбранный трек качается, в плеере пока прежний
    this._held        = false; // паузу нажали, пока трек готовился
    this._listLoading = false; // открытый плейлист ещё читается с YouTube
    this._searchSeq   = 0;
  }

  // ── v14 ApplicationV2 options ─────────────────────────────────────────────
  static DEFAULT_OPTIONS = {
    id: 'lazy-music-app',
    classes: ['lazy-music-app'],
    tag: 'div',
    window: { title: 'Lazy Music', resizable: true, minimizable: true },
    position: { width: 720, height: 620 }
  };

  // scrollable — Foundry сохраняет прокрутку этих списков при перерисовке:
  // сводка с ПК перерисовывает окно, и длинный список не должен прыгать наверх
  static PARTS = {
    main: { template: `modules/${MODULE_ID}/templates/app.html`, scrollable: ['.lm-tracks', '.lm-pl-list'] }
  };

  // ── v12/v13 fallback ──────────────────────────────────────────────────────
  static get defaultOptions() {
    return foundry.utils.mergeObject(super.defaultOptions ?? {}, {
      id: 'lazy-music-app',
      title: 'Lazy Music',
      template: `modules/${MODULE_ID}/templates/app.html`,
      width: 720, height: 620,
      resizable: true, minimizable: true,
      classes: ['lazy-music-app']
    });
  }

  static _instance = null;

  static open() {
    if (!this._instance) {
      this._instance = new LMApp();
      // Загружаем сохранённые плейлисты сразу
      this._instance._refreshPlaylists();
    }
    // Что уже скачано и жив ли помощник — узнаём в фоне, окно ждать не должно.
    // render() в v12 возвращает сам объект, в v14 — промис; Promise.resolve ровняет.
    const app = this._instance;
    Promise.resolve(app.render(true)).then(() => app._syncCacheState());
    return app;
  }

  /** Перечитывает кэш и статус помощника, затем перерисовывает список. */
  async _syncCacheState() {
    await Promise.all([LMCache.refresh(), this._pingHelper()]);
    this.render(false); // при закрытом окне это no-op
    this._nameFiles();
    LMOffline.onCached = (id, url) => { this._markCached(id); this._measure(id, url); };
    LMOffline.kick();
    LMEdits.fetch();
    this._sweepLoudness();
  }

  /**
   * Скачанное — под своими именами: помощник переименует файлы, названия
   * которых мы знаем. Играющий не трогаем: у игроков он ещё грузится.
   */
  async _nameFiles() {
    if (!game.user.isGM || this._helperAlive === false) return;
    const own = LMSettings.getTrackNames();
    const names = {};
    const lists = [this.tracks, this.queue, ...LMSettings.getCustomPlaylists().map(p => p.tracks)];
    for (const t of lists.flat()) {
      if (!t?.title || t.id === this.track?.id || !LMCache.has(t.id) || names[t.id]) continue;
      names[t.id] = { a: t.artist || '', t: own[t.id] || t.title };
    }
    const key = JSON.stringify(names);
    if (key === this._named || key === '{}') return;
    try {
      const res = await fetch(`${LMApp.HELPER_URL}/api/cache/names`, { method: 'POST', body: key, signal: AbortSignal.timeout(10000) });
      if (!res.ok) return;
      this._named = key;
      const { urls } = await res.json();
      for (const [id, url] of Object.entries(urls ?? {})) LMCache.remember(id, url);
    } catch { /* помощника нет — в другой раз */ }
  }

  /** «Скачать плейлист» — включить или выключить (offline.mjs). */
  _toggleOffline() {
    if (!this.playlist || this.searchMode) return;
    const on = LMOffline.toggle(this.playlist.id, this.tracks);
    if (on && this._helperAlive === false) ui.notifications.warn(L('HelperDownDownload'));
    this.render(false);
  }

  _offlineText() {
    return LF('DownloadedOf', { n: this.tracks.filter(t => LMCache.has(t.id)).length, all: this.tracks.length });
  }

  // ── Ровная громкость (loudness.mjs) ─────────────────────────────────────

  /** Множитель громкости играющего трека. У YouTube-плеера своя громкость — 1. */
  _trackGain() {
    return this.relayMode && this.track ? LMLoudness.gain(this._sound()) : 1;
  }

  /** Под чем записана громкость играющего: правка звучит иначе, чем сам трек. */
  _sound() {
    const id = this.track?.id;
    return this._soundId?.split('~')[0] === id ? this._soundId : id;
  }

  _applyGMAudioVol() {
    if (_gmAudio) _gmAudio.volume = Math.min(1, this._getFoundryVol() * this.gmVolume * this._trackGain());
  }

  /** Поправку играющего — себе и игрокам. */
  _pushTrackGain() {
    this._applyGMAudioVol();
    if (this.track && this.relayMode && this._syncEnabled()) {
      LMSocket.emit('gain', { id: this.track.id, gain: LMLoudness.gain(this._sound()) });
    }
    this._drawTrackGain();
  }

  /** Замеры по одному: декодирование трека ест память, два разом незачем. */
  _measureQueue = Promise.resolve();

  _measure(id, url) {
    // Нечем декодировать (старый браузер) — и мерить нечем
    if (!game.user.isGM || LMLoudness.known(id) || typeof OfflineAudioContext === 'undefined') return this._measureQueue;
    this._measureQueue = this._measureQueue.then(async () => {
      if (LMLoudness.known(id)) return;
      try {
        const l = await measureUrl(new URL(url, window.location.href).href);
        LMLoudness.setLoudness(id, l);
        if (this._sound() === id && this.relayMode) this._pushTrackGain();
      } catch (e) {
        console.warn('Lazy Music | замер громкости не вышел:', id, e?.message ?? e);
      }
    });
    return this._measureQueue;
  }

  /**
   * Скачанные раньше треки меряются в фоне, по одному в несколько секунд:
   * чтобы и старые плейлисты играли ровно, а Foundry не подтормаживал.
   */
  async _sweepLoudness() {
    if (this._sweeping || !game.user.isGM || typeof OfflineAudioContext === 'undefined') return;
    this._sweeping = true;
    try {
      for (const [id, path] of [...LMCache._map]) {
        if (LMLoudness.known(id)) continue;
        await this._measure(id, path);
        await new Promise(r => setTimeout(r, 2000));
      }
    } finally {
      this._sweeping = false;
    }
  }

  /** Тише или громче этот трек — шагом ADJ_STEP дБ, запоминается. */
  _adjustTrackGain(dir) {
    if (!this.track || !this.relayMode) return;
    LMLoudness.adjust(this._sound(), dir);
    this._pushTrackGain();
  }

  _drawTrackGain() {
    const el = this._el();
    const box = el?.querySelector('.lm-tg');
    if (!box) return;
    const on = !!this.track && this.relayMode;
    box.toggleAttribute('hidden', !on);
    if (!on) return;
    const db = Math.round(LMLoudness.gainDb(this._sound()));
    const label = box.querySelector('#lm-tg-db');
    label.textContent = db ? `${db < 0 ? '−' : '+'}${Math.abs(db)} ${L('Db')}` : `0 ${L('Db')}`;
    label.title = L('TrackGainHint');
  }

  _el() {
    return this.element instanceof HTMLElement ? this.element : this.element?.[0];
  }

  // Список плейлистов сайдбара: на вкладке YouTube сверху — свои (собранные
  // из поиска), затем обычные YouTube-плейлисты
  _refreshPlaylists() {
    const custom = LMSettings.getCustomPlaylists().map(p => ({
      id: p.id, name: p.name, trackCount: p.tracks.length,
      image: p.tracks[0]?.albumArt || '', source: 'youtube', custom: true
    }));
    this.playlists = [...custom, ...LMSettings.getPlaylists()];
  }

  // ── Template data ─────────────────────────────────────────────────────────
  async _prepareContext() { return this._getData(); }
  getData()               { return this._getData(); }

  _getData() {
    // Отмечаем, что уже лежит на диске: такие треки играют без помощника
    const tracks   = LMCache.mark(this.searchMode ? this.searchResults : this.tracks);
    // С правкой трек играет и без скачанного исходного — бледным не показываем
    for (const t of tracks) if ((t.edited = !!LMEdits.ready(t.id))) t.cached = true;
    const uncached = tracks.some(t => !t.cached);
    return {
      playlists: this.playlists,
      playlist: this.playlist,
      tracks,
      helperDown: this._helperAlive === false,
      // Подсказка «как закэшировать» нужна, только если нескачанное реально есть
      cacheHint: this._helperAlive === false && uncached,
      searchMode: this.searchMode,
      listLoading: this._listLoading && !this.searchMode,
      emptyText: this.searchMode ? L('FindNone') : this.playlist ? L('PlaylistEmpty') : '',
      offlineShown: !this.searchMode && !!this.playlist && this.tracks.length > 0,
      offlineOn: !!this.playlist && LMOffline.isOn(this.playlist.id),
      offlineText: this.playlist ? this._offlineText() : '',
      radioView: this.searchMode ? this.radioView : null,
      findShown: this._findShown(),
      findQuery: this._findShown() ? (this._finds.get(this.playlist.id) ?? '') : '',
      track: this.track,
      // Плашка «сейчас играет»: показываем обложку или заглушку, но не обе
      npArt:     this.track?.albumArt || '',
      npShowArt: !!this.track?.albumArt,
      npShowPh:  !!this.track && !this.track.albumArt,
      npTitle:   this.track ? (this.track.displayTitle || this.track.title || '') : '',
      npArtist:  this.track?.artist || '',
      playing: this.playing,
      volume: this._getFoundryVol(),
      shuffle: this.shuffle,
      repeat: this.repeat,
      ytApiKey: !!LMSettings.get('youtubeApiKey'),
      customView: !!this.playlist?.custom && !this.searchMode,
      canAddToCustom: !this.playlist?.custom,
      syncToPlayers: LMSettings.get('syncToPlayers'),
      gmVolume:    this.gmVolume,
      gmVolumePct: Math.round(this.gmVolume * 100)
    };
  }

  // ── Listeners ─────────────────────────────────────────────────────────────
  _attachListeners(html) {
    const root = html instanceof HTMLElement ? html : html[0];
    const on = (sel, ev, fn) => root.querySelectorAll(sel).forEach(el => { el.removeEventListener(ev, el['_lm_' + sel + ev]); const h = fn.bind(this); el['_lm_' + sel + ev] = h; el.addEventListener(ev, h); });

    on('#lm-add-playlist',    'click', () => this._addPlaylistDialog());
    on('#lm-from-phone',      'click', () => this._fromPhone());
    on('.lm-pl-item',         'click', e => { if (!e.target.closest('.lm-pl-del')) this._loadPlaylist(e.currentTarget.dataset.id); });
    on('.lm-pl-del',          'click', e => { e.stopPropagation(); this._delPlaylist(e.currentTarget.closest('.lm-pl-item').dataset.id); });
    on('.lm-track',           'click', e => { if (!e.target.closest('.lm-rename-btn, .lm-addpl-btn, .lm-deltrack-btn')) this._playFromView(+e.currentTarget.dataset.i); });
    on('.lm-rename-btn',      'click', e => { e.stopPropagation(); this._renameTrack(+e.currentTarget.closest('.lm-track').dataset.i); });
    on('.lm-addpl-btn',       'click', e => { e.stopPropagation(); this._addTrackToCustomDialog(+e.currentTarget.closest('.lm-track').dataset.i); });
    on('.lm-deltrack-btn',    'click', e => { e.stopPropagation(); this._removeTrackFromCustom(+e.currentTarget.closest('.lm-track').dataset.i); });
    on('#lm-play-pause',      'click', () => this._togglePlay());
    on('#lm-prev',            'click', () => this._prev());
    on('#lm-next',            'click', () => this._next());
    on('#lm-stop',            'click', () => this._stop());
    on('#lm-radio',           'click', () => this._startRadio());
    on('#lm-shuffle',         'click', () => {
      this.shuffle = !this.shuffle;
      root.querySelector('#lm-shuffle')?.classList.toggle('active', this.shuffle);
      // Следующий теперь другой — греем его
      this._shuffleNext = null;
      if (this.track && this.relayMode) this._prefetchNext(this.track.id);
    });
    on('#lm-repeat',          'click', () => { this.repeat  = !this.repeat;  root.querySelector('#lm-repeat')?.classList.toggle('active', this.repeat); });
    // Громкость управляется ползунком 'Музыка' в панели Foundry
    on('#lm-search-input',    'keydown', e => { if (e.key === 'Enter') this._search(e.target.value); });
    on('#lm-search-btn',      'click', () => this._search(root.querySelector('#lm-search-input')?.value));
    on('#lm-clear-search',    'click', () => {
      const input = root.querySelector('#lm-search-input');
      if (input) input.value = '';
      this._searchSeq++;
      this.searchMode = false; this.searchResults = []; this.radioView = null; this._scrollTop = true; this.render(false);
    });
    on('#lm-find-input',      'input', e => { this._finds.set(this.playlist?.id, e.target.value); this._applyFind(); });
    on('#lm-find-input',      'keydown', e => { if (e.key === 'Escape' && e.target.value) { e.preventDefault(); e.stopPropagation(); this._clearFind(); } });
    on('#lm-offline',         'click', () => this._toggleOffline());
    on('#lm-find-clear',      'click', () => this._clearFind());
    on('#lm-sync-toggle',     'change', e => this._setSync(e.target.checked));
    on('#lm-open-cache',      'click', () => this._openCacheFolder());
    on('#lm-clear-cache',     'click', () => this._clearCache());
    on('#lm-update-ytdlp',    'click', () => this._updateYtdlp());
    on('#lm-export-log',      'click', () => LMLog.download());
    on('#lm-gm-vol-slider',   'input',  e => this._setGMVolume(parseFloat(e.target.value)));
    on('#lm-tg-down',         'click',  () => this._adjustTrackGain(-1));
    on('#lm-tg-up',           'click',  () => this._adjustTrackGain(+1));

    // Progress bar drag
    const pb = root.querySelector('#lm-progress-bar');
    if (pb) {
      pb.addEventListener('pointerdown', (e) => {
        this.seeking = true;
        pb.setPointerCapture(e.pointerId);
        const pct = (e.clientX - pb.getBoundingClientRect().left) / pb.offsetWidth;
        this._updateProgressUI(pct);
        const up = (ev) => {
          this.seeking = false;
          pb.releasePointerCapture(ev.pointerId);
          this._seekTo((ev.clientX - pb.getBoundingClientRect().left) / pb.offsetWidth);
          pb.removeEventListener('pointermove', move);
          pb.removeEventListener('pointerup', up);
        };
        const move = (ev) => {
          const p = Math.max(0, Math.min(1, (ev.clientX - pb.getBoundingClientRect().left) / pb.offsetWidth));
          this._updateProgressUI(p);
        };
        pb.addEventListener('pointermove', move);
        pb.addEventListener('pointerup', up);
      });
    }

    // Init YT player
    initGMYTPlayer();
  }

  // ApplicationV2 hook
  _onRender(context, options) {
    this._attachListeners(this.element);
    this._applyFind();
    this._drawTrackGain();
    // Открыли другой список или поиск — его смотрят с начала
    if (this._scrollTop) {
      this._scrollTop = false;
      const list = this._el()?.querySelector('.lm-tracks');
      if (list) list.scrollTop = 0;
    }
    // Окно открыли заново посреди трека: полоса встаёт на место и идёт дальше
    if (this.track) { this._readPosition(); this._updateProgressBar(); }
    if (this.playing) this._startProgress();
  }

  // Перерисовка не стирает набранное в поиске: сводка с ПК может прийти,
  // пока Мастер печатает. Фокус Foundry возвращает сам
  _syncPartState(partId, newElement, priorElement, state) {
    super._syncPartState?.(partId, newElement, priorElement, state);
    const was = priorElement?.querySelector('#lm-search-input');
    const now = newElement?.querySelector('#lm-search-input');
    if (was && now) now.value = was.value;
  }
  // ── Поиск по плейлисту ────────────────────────────────────────────────────
  _findShown() { return !this.searchMode && !!this.playlist && this.tracks.length > FIND_FROM; }

  // Прячем строки, а не перерисовываем: набранное и фокус остаются на месте.
  // Найденная строка играет весь плейлист с этого места — номер у неё прежний
  _applyFind() {
    const el = this._el();
    if (!el) return;
    const input = el.querySelector('#lm-find-input');
    const query = input ? input.value : '';
    let shown = 0;
    el.querySelectorAll('.lm-tracks .lm-track').forEach(row => {
      const t = this.tracks[+row.dataset.i];
      const ok = !input || !t || findMatches(t, query);
      row.hidden = !ok;
      if (ok) shown++;
    });
    el.querySelector('#lm-find-clear')?.toggleAttribute('hidden', !query);
    el.querySelector('.lm-find-none')?.toggleAttribute('hidden', !input || shown > 0);
  }

  _clearFind() {
    this._finds.delete(this.playlist?.id);
    const input = this._el()?.querySelector('#lm-find-input');
    if (input) { input.value = ''; input.focus(); }
    this._applyFind();
  }

  // v12/v13 hook
  activateListeners(html)     { super.activateListeners?.(html); this._attachListeners(html); }

  // ── Playlists ─────────────────────────────────────────────────────────────
  async _addPlaylistDialog() {
    const label = L('PlaylistUrlYT');
    let url;
    // v14 DialogV2
    if (foundry.applications?.api?.DialogV2) {
      url = await foundry.applications.api.DialogV2.prompt({
        window: { title: L('AddPlaylist') },
        content: `<div style="padding:8px"><label>${label}</label><input type="text" name="url" style="width:100%;margin-top:4px;background:#1a1a24;border:1px solid #2a2a3e;color:#e8e0d0;padding:5px 8px;border-radius:4px;" autofocus></div>`,
        ok: { callback: (event) => event.target.closest('form')?.querySelector('[name=url]')?.value?.trim() ?? event.target.form?.url?.value?.trim() ?? '' }
      }).catch(() => null);
    } else {
      url = await Dialog.prompt({
        title: L('AddPlaylist'),
        content: `<div class="form-group"><label>${label}</label><input type="text" id="pl-url" style="width:100%"></div>`,
        callback: h => h.find('#pl-url').val()?.trim(),
        rejectClose: false
      }).catch(() => null);
    }
    if (!url) return;
    await this._addYTPlaylist(url);
  }

  async _addYTPlaylist(url) {
    try {
      ui.notifications.info(L('LoadingPlaylistInfo'));
      const id   = YouTubeAPI.extractPlaylistId(url);
      const info = await YouTubeAPI.getPlaylistInfo(id);
      const pl   = { id, name: info.snippet.title, trackCount: info.contentDetails.itemCount, image: info.snippet.thumbnails?.medium?.url || '', source: 'youtube' };
      LMSettings.addPlaylist(pl);
      this._refreshPlaylists();
      this.render(false);
      ui.notifications.info(LF('PlaylistAdded', { name: pl.name }));
    } catch (e) { ui.notifications.error(LF('YouTubeError', { error: e.message })); }
  }

  /**
   * Удаление — только после «да»: свой список через пару секунд исчезает
   * и на ПК, и на телефоне. Перед удалением своего — копия (settings.mjs).
   */
  async _delPlaylist(id) {
    const pl = this.playlists.find(p => p.id === id);
    if (!pl) return;
    const esc = (s) => foundry.utils.escapeHTML(String(s || ''));
    const text = pl.custom
      ? LF('DeletePlaylistCustom', { name: esc(pl.name), n: pl.trackCount })
      : LF('DeletePlaylistYT', { name: esc(pl.name) });
    if (!(await this._phoneAsk(L('DeletePlaylistTitle'), `<p>${text}</p>`))) return;
    if (id.startsWith('custom-')) {
      LMSettings.backup('delete');
      LMSettings.deleteCustomPlaylist(id);
    } else LMSettings.removePlaylist(id);
    this._refreshPlaylists();
    if (this.playlist?.id === id) { this.playlist = null; this.tracks = []; }
    this.render(false);
  }

  async _loadPlaylist(id) {
    const pl = this.playlists.find(p => p.id === id);
    if (!pl) return;
    this.playlist = pl;
    this._searchSeq++;
    this.searchMode = false; this.searchResults = []; this.radioView = null;
    this._scrollTop = true;
    this._listLoading = !pl.custom;

    // Свой плейлист — треки лежат локально, в сеть ходить не нужно
    if (pl.custom) {
      this.tracks = this._customTracks(id);
      this.render(false);
      this._syncCacheState();
      return;
    }

    // Пока грузится, в окне значок загрузки, а не прежний список.
    // Играющему это не мешает: у него своя очередь
    this.tracks = [];
    this.render(false);
    ui.notifications.info(LF('LoadingPlaylist', { name: pl.name }));
    try {
      const tracks = await YouTubeAPI.getPlaylistItems(id);
      if (this.playlist?.id !== id) return; // пока грузился, открыли другой
      this.tracks = tracks;
      this._listLoading = false;
      LMOffline.seen(id, tracks);
      this.render(false);
      this._syncCacheState();
    } catch (e) {
      ui.notifications.error(LF('LoadFailed', { error: e.message }));
      if (this.playlist?.id === id) { this.playlist = null; this._listLoading = false; this.render(false); }
    }
  }

  /** Треки своего списка из хранилища, с переименованиями. */
  _customTracks(id) {
    const stored = LMSettings.getCustomPlaylists().find(p => p.id === id);
    return (stored?.tracks ?? []).map(t => {
      const customName = LMSettings.getTrackName(t.id);
      return { ...t, displayTitle: customName || t.title, isRenamed: !!customName };
    });
  }

  // ── Свои плейлисты: добавление/удаление треков ────────────────────────────

  async _addTrackToCustomDialog(i) {
    const pool  = this.searchMode ? this.searchResults : this.tracks;
    const track = pool[i];
    if (!track || track.source !== 'youtube') return;

    const esc = (s) => foundry.utils.escapeHTML(String(s || ''));
    const customs = LMSettings.getCustomPlaylists();
    const options = customs.map(p => `<option value="${p.id}">${esc(p.name)} (${p.tracks.length})</option>`).join('')
      + `<option value="__new__"${customs.length ? '' : ' selected'}>${L('NewPlaylistOption')}</option>`;
    const inputStyle = 'width:100%;margin-top:4px;background:#1a1a24;border:1px solid #2a2a3e;color:#e8e0d0;padding:5px 8px;border-radius:4px;';
    const content = `<div style="padding:8px">
      <div style="margin-bottom:8px;color:#8a8270;font-size:12px;">${esc(track.displayTitle || track.title)}</div>
      <label>${L('WhichPlaylist')}</label>
      <select name="pl" style="${inputStyle}">${options}</select>
      <label style="display:block;margin-top:8px;">${L('NewPlaylistName')}</label>
      <input type="text" name="newname" placeholder="${L('NewPlaylistPlaceholder')}" style="${inputStyle}">
    </div>`;

    let result;
    if (foundry.applications?.api?.DialogV2) {
      result = await foundry.applications.api.DialogV2.prompt({
        window: { title: L('AddToCustom') },
        content,
        ok: { callback: (event) => {
          const form = event.target.closest('form') ?? event.target.form;
          return { pl: form?.querySelector('[name=pl]')?.value, newname: form?.querySelector('[name=newname]')?.value?.trim() };
        } }
      }).catch(() => null);
    } else {
      result = await Dialog.prompt({
        title: L('AddToCustom'),
        content,
        callback: h => ({ pl: h.find('[name=pl]').val(), newname: h.find('[name=newname]').val()?.trim() }),
        rejectClose: false
      }).catch(() => null);
    }
    if (!result) return;

    let plId = result.pl;
    if (plId === '__new__' || result.newname) {
      // Вписали имя, которое уже есть, — кладём в тот список, а не
      // заводим второй с тем же именем
      plId = (LMSettings.findCustomByName(result.newname) ?? LMSettings.createCustomPlaylist(result.newname)).id;
    }
    if (!plId) return;

    const added = LMSettings.addTrackToCustomPlaylist(plId, track);
    const plName = LMSettings.getCustomPlaylists().find(p => p.id === plId)?.name ?? '';
    ui.notifications.info(added
      ? LF('TrackAdded', { track: track.displayTitle || track.title, playlist: plName })
      : LF('AlreadyInPlaylist', { name: plName }));
    this._afterLibraryChange();
  }

  _removeTrackFromCustom(i) {
    if (!this.playlist?.custom) return;
    const track = this.tracks[i];
    if (!track) return;
    LMSettings.removeTrackFromCustomPlaylist(this.playlist.id, track.id);
    this._afterLibraryChange();
  }

  /**
   * Свои списки поменялись — правкой здесь, сводкой с ПК или переносом с
   * телефона. Открытый список перечитывается, не трогая поиск, а очередь
   * идёт за своим списком.
   */
  _afterLibraryChange() {
    this._refreshPlaylists();
    if (this.playlist?.custom) {
      this.playlist = this.playlists.find(p => p.id === this.playlist.id) ?? null;
      this.tracks = this.playlist ? this._customTracks(this.playlist.id) : [];
    }
    this._followQueue();
    this.render(false);
    LMOffline.kick(); // в плейлист, скачанный целиком, добавился трек
  }

  /**
   * Очередь из своего списка повторяет его нынешний вид, а играющий трек
   * остаётся играющим: номер в очереди ищется по нему. Иначе лайк с
   * телефона в начало списка сдвинул бы всё на одну строку, и трек сыграл
   * бы дважды. Убрали сам играющий — дальше пойдёт тот, что стоял за ним.
   * Список удалили или переименовали — очередь доигрывает, как была.
   */
  _followQueue() {
    const from = this.queueFrom;
    if (!from?.startsWith('custom-')) return;
    if (!LMSettings.getCustomPlaylists().some(p => p.id === from)) return;
    const fresh = this._customTracks(from);
    const at = this.track ? fresh.findIndex(t => t.id === this.track.id) : -1;
    if (at >= 0) {
      this.trackIdx = at;
    } else {
      // Встаём перед первым из тех, что шли за играющим и остались в списке
      const after = this.queue.slice(this.trackIdx + 1)
        .map(t => fresh.findIndex(f => f.id === t.id))
        .find(i => i >= 0);
      this.trackIdx = (after ?? fresh.length) - 1;
    }
    this.queue = fresh;
    this._shuffleNext = null; // номера сдвинулись
  }

  // ── Player synchronization ───────────────────────────────────────────────

  _syncEnabled() {
    return !!LMSettings.get('syncToPlayers');
  }

  _currentPlaybackPayload() {
    // Пока трек качается, в плеере прежний: скажем, когда новый заиграет
    if (!this.track || this._downloading) return null;
    const position = this._loadingId ? 0 : this.relayMode
      ? (loopAt(getGMAudio().currentTime, this._loop) || this.position || 0)
      : (getYTPlayer()?.getCurrentTime?.() || this.position || 0);
    return { track: this._playPayload(position), playing: this.playing };
  }

  /** Команда «играй» игрокам: трек, место, громкость Мастера, у файла — адрес, петля и поправка. */
  _playPayload(position) {
    const p = {
      ...this.track, videoId: this.track.id, position, gmVolume: this.gmVolume,
      title: this.track.displayTitle || this.track.title
    };
    if (this.relayMode) {
      p.streamUrl = this._relayUrl || getGMAudio().src;
      p.loop = this._loop ?? null;
      p.gain = LMLoudness.gain(this._sound());
    }
    return p;
  }

  /** Трек готов — игрокам. Мастер успел нажать паузу — пусть откроют и ждут. */
  _announce() {
    if (!this._syncEnabled()) return;
    const track = this._playPayload(0);
    if (this._held) LMSocket.emit('state', { gmVolume: this.gmVolume, playback: { track, playing: false } });
    else LMSocket.emit('play', track);
  }

  /** Что играет у ведущего Мастера — для журнала раз в минуту (log.mjs). */
  logState() {
    if (!this.track) return null;
    const r2 = (x) => Math.round(x * 100) / 100;
    return {
      id: this.track.id,
      mode: this.relayMode ? 'stream' : 'yt',
      pos: Math.round(this._readPosition()),
      paused: !this.playing,
      vol: r2(Math.min(1, this._getFoundryVol() * this.gmVolume)),
      gv: r2(this.gmVolume),
      sync: this._syncEnabled(),
    };
  }

  /** Какой трек и откуда взят — в журнал. */
  _logTrack(videoId, from, extra = {}) {
    LMLog.add('track', {
      id: videoId, title: this.track?.displayTitle || this.track?.title,
      from, sync: this._syncEnabled(), ...extra,
    });
  }

  _emitState(targetId = null) {
    LMSocket.emit('state', {
      gmVolume: this.gmVolume,
      playback: this._currentPlaybackPayload()
    }, { targetId });
  }

  async _setSync(enabled) {
    await LMSettings.set('syncToPlayers', enabled);
  }

  /** Трансляцию переключили — здесь или в настройках модуля. Дело ведущего Мастера. */
  _syncChanged(enabled) {
    if (this.track) {
      if (enabled) this._emitState(); else LMSocket.emit('stop');
    }
    this.render(false);
  }

  syncStateToPlayer(userId) {
    // Отвечает только тот, у кого играет: второй Мастер с пустым окном
    // своим «ничего» остановил бы музыку у подключившегося
    if (!this._syncEnabled() || !userId || !this.track) return;
    this._emitState(userId);
  }

  // ── Playback ──────────────────────────────────────────────────────────────

  /** Нажали трек в окне: очередью становится то, что сейчас открыто. */
  _playFromView(i) {
    const pool = this.searchMode ? this.searchResults : this.tracks;
    if (!pool[i] || this._playLock) return;
    // Включили своё — недособранное радио очередь уже не тронет
    if (!(this.searchMode && this.radioView)) cancelRadio();
    this.queue = [...pool];
    this.queueFrom = this.searchMode ? null : (this.playlist?.id ?? null);
    this._skippedIds?.clear();
    // Слушал музыку другого Мастера — теперь ведёт сам, чужая замолкает
    PlayerReceiver.stop();
    this._playIdx(i);
  }

  /** Играет i-й трек очереди. */
  async _playIdx(i) {
    if (this._playLock) return;
    if (i < 0 || i >= this.queue.length) return;
    this._playLock = true;
    setTimeout(() => this._playLock = false, 300);

    this.trackIdx  = i;
    this.track     = this.queue[i];
    this._shuffleNext = null; // выберется заново, когда трек заиграет
    this.position  = 0;
    this.duration  = 0;
    this.playing   = true;
    this._held     = false;

    this._updateNowPlaying();

    // Сначала кэш на диске, потом ретранслятор, в последнюю очередь YT-iframe.
    this._playTrack(this.track.id);
  }

  // ── Откуда берётся звук ───────────────────────────────────────────────────
  //
  // По порядку:
  //  0. Файл уже лежит в Data/lazy-music-cache/ — играем прямо оттуда.
  //     Помощник для этого не нужен вовсе: папку раздаёт сам Foundry, а её
  //     содержимое модуль видит через FilePicker.browse (см. cache.mjs).
  //     Сюда же попадают файлы, положенные в папку вручную.
  //  1. Встроенный помощник (server/helper.mjs) на машине GM — скачивает
  //     недостающее в ту же папку и возвращает ОТНОСИТЕЛЬНЫЙ путь, который
  //     каждый клиент открывает со своего же адреса Foundry.
  //  2. Внешний сервер из настройки serverUrl (старый способ, P:\сайт).
  //  3. Никто не ответил — откат на YouTube-iframe, как раньше, плюс подсказка
  //     в окне модуля о том, как включить кэширование.

  static HELPER_URL = 'http://127.0.0.1:8766';

  _serverUrl() {
    const u = (LMSettings.get('serverUrl') || '').trim().replace(/\/+$/, '');
    return u || null;
  }

  _relaySources() {
    const h = LMApp.HELPER_URL;
    // Исполнитель и название — помощнику для копии с SoundCloud, когда YouTube
    // просит подтвердить, что не бот (helper.mjs, с 2.15.0)
    // Своё название — для имени файла (с 2.16.0)
    // Обход замедления YouTube (с 2.18.0) — помощник узнаёт о настройке из запроса
    const dpi = `&dpi=${LMSettings.get('dpiBypass') ? 1 : 0}`;
    const who = t => (t?.title ? `&a=${encodeURIComponent(t.artist || '')}&t=${encodeURIComponent(t.title)}` : '') +
      (t?.displayTitle && t.displayTitle !== t.title ? `&n=${encodeURIComponent(t.displayTitle)}` : '');
    const sources = [{
      name:        'помощник',
      local:       true, // качает в нашу же папку кэша — результат можно запомнить
      ping:        () => `${h}/api/ping`,
      ensure:      (id, t) => `${h}/api/yt/ensure?id=${encodeURIComponent(id)}${who(t)}${dpi}`,
      prefetch:    (id, t) => `${h}/api/yt/prefetch?id=${encodeURIComponent(id)}${who(t)}${dpi}`,
      cacheStatus: () => `${h}/api/cache/status`,
      cacheClear:  () => `${h}/api/cache/clear`,
      cacheClearOptions: { method: 'POST' },
      resolve:     d  => d.url
    }];
    const server = this._serverUrl();
    if (server) sources.push({
      name:        'сервер',
      local:       false,
      ping:        () => `${server}/api/cache/status`,
      ensure:      id => `${server}/api/yt/ensure?id=${encodeURIComponent(id)}`,
      prefetch:    id => `${server}/api/yt/prefetch?id=${encodeURIComponent(id)}`,
      cacheStatus: () => `${server}/api/cache/status`,
      cacheClear:  () => `${server}/api/cache/clear`,
      cacheClearOptions: {},
      resolve:     d  => server + d.url
    });
    return sources;
  }

  /** Жив ли хоть один ретранслятор. Результат оседает в this._helperAlive. */
  async _pingHelper() {
    for (const s of this._relaySources()) {
      try {
        const res = await fetch(s.ping(), { signal: AbortSignal.timeout(1500) });
        if (res.ok) return this._helperAlive = true;
      } catch { /* не отвечает — пробуем следующий */ }
    }
    return this._helperAlive = false;
  }

  async _openCacheFolder() {
    try {
      const res = await fetch(`${LMApp.HELPER_URL}/api/cache/open`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.opened) throw new Error(data.error || `HTTP ${res.status}`);
      ui.notifications.info(L('CacheOpened'));
    } catch {
      ui.notifications.warn(L('HelperDownOpen'));
    }
  }

  // ── Очистка кэша скачанной музыки (кнопка-метла в шапке) ──────────────────
  async _clearCache() {
    for (const s of this._relaySources()) {
      let st;
      try {
        const res = await fetch(s.cacheStatus());
        st = await res.json();
        if (!res.ok) continue;
      } catch { continue; } // источник не отвечает — пробуем следующий

      const mb = (st.bytes / 1048576).toFixed(0);
      if (!st.files) {
        ui.notifications.info(L('CacheEmpty'));
        return;
      }

      const msg = LF('CacheConfirm', { files: st.files, mb });
      let ok;
      if (foundry.applications?.api?.DialogV2) {
        ok = await foundry.applications.api.DialogV2.confirm({
          window: { title: L('CacheTitle') },
          content: `<p>${msg}</p>`
        }).catch(() => false);
      } else {
        ok = await Dialog.confirm({ title: L('CacheTitle'), content: `<p>${msg}</p>` }).catch(() => false);
      }
      if (!ok) return;

      try {
        const data = await (await fetch(s.cacheClear(), s.cacheClearOptions)).json();
        const freedMb = (data.freed / 1048576).toFixed(0);
        const skipped = st.files - data.cleared;
        ui.notifications.info(LF('CacheCleared', { files: data.cleared, mb: freedMb }) +
          (skipped > 0 ? LF('CacheSkipped', { n: skipped }) : ''));
        this._syncCacheState(); // точки «в кэше» должны погаснуть
      } catch (e) {
        ui.notifications.error(LF('CacheError', { error: e?.message ?? e }));
      }
      return;
    }
    ui.notifications.warn(L('HelperDownCache'));
  }

  // ── Обновление yt-dlp (кнопка в шапке) ────────────────────────────────────
  // YouTube ломает извлечение волнами, а бинарник сам не обновляется. Когда он
  // устаревает, скачивание падает с 403, модуль откатывается на YouTube-iframe,
  // и у игроков появляется ошибка 150 — при том что у Мастера всё играет.
  // Поэтому кнопка нужна на виду, а не в документации.
  async _updateYtdlp() {
    // Обновляем только своего помощника: внешний сервер «Моя Музыка» не наш.
    let current;
    try {
      const res = await fetch(`${LMApp.HELPER_URL}/api/ytdlp/version`,
        { signal: AbortSignal.timeout(5000) });
      current = await res.json().catch(() => ({}));
      if (!res.ok || !current.version) throw new Error(current.error || `HTTP ${res.status}`);
    } catch {
      ui.notifications.warn(L('HelperDownUpdate'));
      return;
    }

    const msg = LF('UpdateConfirm', {
      version: current.version,
      days: current.ageDays ?? '?'
    });
    let ok;
    if (foundry.applications?.api?.DialogV2) {
      ok = await foundry.applications.api.DialogV2.confirm({
        window: { title: L('UpdateTitle') },
        content: `<p>${msg}</p>`
      }).catch(() => false);
    } else {
      ok = await Dialog.confirm({ title: L('UpdateTitle'), content: `<p>${msg}</p>` }).catch(() => false);
    }
    if (!ok) return;

    ui.notifications.info(L('Updating'));
    try {
      // Таймаут не ставим: качается около 18 МБ, на медленной сети это минуты.
      const res  = await fetch(`${LMApp.HELPER_URL}/api/ytdlp/update`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (data.updated) ui.notifications.info(LF('Updated', { was: data.from, now: data.to }));
      else ui.notifications.info(LF('UpdateNotNeeded', { version: data.to }));
    } catch (e) {
      ui.notifications.error(LF('UpdateError', { error: e?.message ?? e }));
    }
  }


  async _playTrack(videoId) {
    const seq = ++this._playSeq;
    this._loadingId = null;
    this._downloading = false;
    this._errorHandling = false;
    this._soundId = videoId;
    // Есть правка из «Мастерской» ПК — играем её
    const edit = LMEdits.ready(videoId);
    if (edit) {
      this._soundId = `${videoId}~${edit.key}`;
      this._logTrack(videoId, 'edit', { url: edit.url, loop: !!edit.loop });
      this._startFromFile(videoId, edit.url, null, edit.loop);
      return;
    }
    // 0. Уже на диске — играем немедленно, никого не спрашивая
    const local = LMCache.get(videoId);
    if (local) {
      this._logTrack(videoId, 'cache', { url: local });
      this._startFromFile(videoId, local);
      return;
    }
    const asked = performance.now();
    // Пока качается, прежний трек доигрывает; его конец — не повод листать
    this._loadingId = videoId;
    this._downloading = true;

    // 1. Нет — просим ретранслятор скачать. Если дольше 1.5 сек, предупреждаем
    const notify = setTimeout(() =>
      ui.notifications.info(L('Caching')), 1500);

    // Различаем «никто не ответил» (помощник не запущен) и «ответил отказом»
    // (запущен, но конкретный трек не скачался — например, протухли cookies).
    let url = null, source = null, answered = false, failure = null, scCopy = false, bot = null;
    for (const s of this._relaySources()) {
      try {
        const res  = await fetch(s.ensure(videoId, this.track?.id === videoId ? this.track : null));
        answered = true;
        const data = await res.json().catch(() => ({}));
        if (data.code === 'bot' || data.bot) bot = { cookies: data.cookies };
        const known = { bot: 'ErrBot', age: 'ErrAge', nofile: 'ErrNoFile', badid: 'ErrBadId' }[data.code];
        if (!res.ok || !data.ready) throw new Error(known ? L(known) : data.error || `HTTP ${res.status}`);
        url = s.resolve(data);
        source = s;
        scCopy = Boolean(data.sc);
        break;
      } catch (e) {
        failure = e?.message ?? String(e);
        console.warn(`Lazy Music | ретранслятор «${s.name}»:`, failure);
        LMLog.add('relay', { id: videoId, src: s.name, answered, err: failure });
      }
    }
    clearTimeout(notify);
    if (seq !== this._playSeq) return; // пока качалось — включили другой трек или нажали «стоп»
    this._loadingId = null;
    this._downloading = false;

    this._helperAlive = answered;

    // 2. Скачать не вышло — играем по-старому через YouTube. Если помощника
    //    вовсе нет, в окне появляется подсказка, как включить кэширование
    if (!url) {
      this._logTrack(videoId, 'youtube', { why: answered ? 'не скачался' : 'помощник не отвечает' });
      this._botFailed = bot ? videoId : null;
      if (bot) {
        const msg = this._botNotice(bot.cookies);
        if (msg) ui.notifications.warn(msg, { permanent: true });
      } else if (answered) {
        ui.notifications.warn(LF('CacheFailed', { error: failure ?? '' }));
      } else if (!this._relayWarned) {
        this._relayWarned = true;
        ui.notifications.warn(L('HelperFallback'));
      }
      this.render(false); // показать подсказку и пригасить нескачанные треки
      this.relayMode = false;
      this._relayUrl = null;
      _gmAudio?.pause();
      initGMYTPlayer((p) => {
        if (seq !== this._playSeq) return;
        p.setVolume(Math.round(Math.min(1, this._getFoundryVol() * this.gmVolume) * 100));
        if (this._held) p.cueVideoById(videoId); else p.loadVideoById(videoId);
      });
      this._announce();
      return;
    }

    // Помощник качает в нашу же папку — значит трек теперь в кэше навсегда.
    // Внешний сервер держит файлы у себя, его ответ запоминать нельзя.
    // Копия с SoundCloud — только пока YouTube отказывает: её не запоминаем
    if (source.local && !scCopy) {
      LMCache.remember(videoId, url);
      this._markCached(videoId);
    }
    if (scCopy) ui.notifications.info(L('PlayingSoundcloud'));
    this._logTrack(videoId, source.local ? 'helper' : 'server', { url, ms: Math.round(performance.now() - asked) });
    this._startFromFile(videoId, url, source);
  }

  /**
   * Подсказка Мастеру, когда YouTube не дал скачать трек («подтвердите, что не бот»).
   * cookies: дней файлу cookies.txt; null — файла нет; undefined — помощник
   * старше 2.17.1 и не сказал. Не чаще раза в 5 минут; иначе null.
   */
  _botNotice(cookies, now = Date.now()) {
    if (now - (this._botNoticeAt ?? -Infinity) < 5 * 60_000) return null;
    this._botNoticeAt = now;
    if (cookies === null) return L('BotCheckNoCookies');
    if (cookies >= 7) return LF('BotCheckOldCookies', { days: cookies });
    return L('BotCheck');
  }

  /** Играет готовый файл (из кэша или от ретранслятора) и рассылает игрокам. */
  _startFromFile(videoId, url, source = null, loop = null) {
    const seq = this._playSeq;
    this.relayMode = true;
    this._loop = loop;
    this._relayUrl = url; // в сокет шлём именно его: относительный путь у каждого клиента свой
    getYTPlayer()?.stopVideo?.(); // глушим YT-iframe, если играл

    const audio = getGMAudio();
    const open = src => {
      audio.src = src;
      audio.loop = !!loop;
      audio.volume = Math.min(1, this._getFoundryVol() * this.gmVolume * this._trackGain());
      if (this._held) return; // паузу нажали, пока трек готовился
      audio.play().catch(e => {
        console.warn('Lazy Music | GM autoplay blocked:', e?.message);
        if (e?.name !== 'AbortError') LMLog.add('blocked', { id: videoId, mode: 'stream', err: e?.name });
      });
    };
    if (loop) {
      // Пока петля разворачивается (до секунды), прежний трек доигрывает —
      // его конец не повод листать
      this._loadingId = videoId;
      loopTape(url, loop).catch(e => {
        console.warn('Lazy Music | петля не развернулась, играю файл как есть:', e?.message ?? e);
        return url;
      }).then(src => {
        if (seq !== this._playSeq) return;
        this._loadingId = null;
        open(src);
      });
    } else open(url);

    this._announce();

    // Не замерен — меряем сейчас: первые секунды громкий трек ещё громкий,
    // потом притихает, а дальше всегда играет ровно
    this._drawTrackGain();
    this._measure(this._sound(), url);
    this._prefetchNext(videoId, source);
  }

  /**
   * Следующий при перемешивании — выбирается заранее, а не в конце трека:
   * иначе его не успеть скачать. Играющий не выбирается.
   */
  _pickShuffled() {
    const n = this.queue.length;
    if (n < 2) return 0;
    let i;
    do { i = Math.floor(Math.random() * n); } while (i === this.trackIdx);
    return i;
  }

  /** Греет кэш следующего трека, чтобы переход был мгновенным. */
  _prefetchNext(videoId, source = null) {
    if (this.queue.length < 2) return;
    if (this.shuffle) this._shuffleNext = this._pickShuffled();
    const next = this.queue[this.shuffle ? this._shuffleNext : (this.trackIdx + 1) % this.queue.length];
    if (!next || next.id === videoId || next.source !== 'youtube') return;
    if (LMCache.has(next.id) || LMEdits.ready(next.id)) return; // уже на диске, качать нечего
    if (this._helperAlive === false) return;        // качать некому
    const s = source ?? this._relaySources()[0];
    fetch(s.prefetch(next.id, next)).catch(() => {});
  }

  /** Зажигает точку «в кэше» у трека, не перерисовывая весь список. */
  _markCached(videoId) {
    const el = this._el();
    const pool = this.searchMode ? this.searchResults : this.tracks;
    pool.forEach((t, i) => {
      if (t.id !== videoId) return;
      t.cached = true;
      el?.querySelector(`.lm-track[data-i="${i}"]`)?.classList.add('lm-cached');
    });
    const count = el?.querySelector('#lm-offline-text');
    if (count) count.textContent = this._offlineText();
  }

  // ── События HTML5-аудио GM (зеркало _onYTState) ───────────────────────────

  _onAudioEnded() {
    if (!this.relayMode) return;
    // Новый трек ещё качается, а старый доиграл — дальше не листаем:
    // иначе выбранный пропустится
    if (this._loadingId) return;
    if (this.repeat) {
      const a = getGMAudio();
      a.currentTime = 0;
      a.play().catch(() => {});
      // Перезапускаем и у игроков
      if (this._syncEnabled() && this.track) LMSocket.emit('play', this._playPayload(0));
    } else {
      this._next();
    }
  }

  _onAudioPlaying() {
    if (!this.relayMode || this._loadingId) return;
    this.playing  = true;
    this.duration = this._loop ? loopLength(this._loop) : getGMAudio().duration || 0;
    this._skippedIds?.clear();
    this._retriedIds?.clear();
    this._errorHandling = false;
    this._startProgress();
    this._updatePlayBtn();
  }

  _onAudioPaused() {
    if (!this.relayMode || this._loadingId) return;
    this.playing = false;
    this._stopProgress();
    this._updatePlayBtn();
  }

  _onAudioError() {
    if (!this.relayMode || !this.track || this._loadingId) return;
    if (this._errorHandling) return;
    const err = getGMAudio().error;
    LMLog.add('error', { id: this.track.id, mode: 'stream', code: err?.code, msg: err?.message, src: this._relayUrl });

    // Правка не открылась — играем обычный трек, а её заберём заново
    const edit = LMEdits.ready(this.track.id);
    if (edit && edit.url === this._relayUrl) {
      LMCache.forgetEdit(this.track.id, LMEdits.items[this.track.id].key);
      this._playTrack(this.track.id);
      return;
    }

    // Файл из кэша не открылся — значит его удалили с диска мимо нас
    // (почистили папку руками). Забываем запись и один раз качаем заново.
    const id = this.track.id;
    if (LMCache.get(id) === this._relayUrl && !this._retriedIds?.has(id)) {
      (this._retriedIds ??= new Set()).add(id);
      LMCache.forget(id);
      console.warn(`Lazy Music | ${id}: файла нет на диске, качаю заново`);
      this._playTrack(id);
      return;
    }

    this._errorHandling = true;
    const name = this.track?.displayTitle || this.track?.title || 'Unknown';
    ui.notifications.warn(LF('StreamError', { name }));
    this._nextLater();
  }

  /** Трек не играет — следующий, но не сразу. За это время включили другой — уже не надо. */
  _nextLater() {
    const seq = this._playSeq;
    setTimeout(() => {
      if (seq !== this._playSeq) return;
      this._errorHandling = false;
      this._next();
    }, 1200);
  }

  _togglePlay() {
    if (!this.track) return;
    this._held = this.playing;
    if (this._loadingId) {
      // Новый трек ещё готовится: пауза дождётся его, а прежний замолкает сразу
      if (this.playing) {
        _gmAudio?.pause();
        getYTPlayer()?.pauseVideo?.();
        if (this._syncEnabled()) LMSocket.emit('pause');
      } else if (!this._downloading && this._syncEnabled()) LMSocket.emit('play', this._playPayload(0));
    } else if (this.relayMode) {
      const a = getGMAudio();
      if (this.playing) {
        a.pause();
        if (this._syncEnabled()) LMSocket.emit('pause');
      } else {
        a.play().catch(() => {});
        if (this._syncEnabled()) LMSocket.emit('play', this._playPayload(this._readPosition()));
      }
    } else {
      const p = getYTPlayer();
      if (this.playing) {
        p?.pauseVideo?.();
        if (this._syncEnabled()) LMSocket.emit('pause');
      } else {
        p?.playVideo?.();
        if (this._syncEnabled()) {
          LMSocket.emit('play', this._playPayload(this._readPosition()));
        }
      }
    }
    this.playing = !this.playing;
    this._updatePlayBtn();
  }

  _stop() {
    cancelRadio();
    this._playSeq++;
    this._loadingId = null;
    this._downloading = false;
    this._errorHandling = false;
    getYTPlayer()?.stopVideo?.();
    if (_gmAudio) { _gmAudio.pause(); _gmAudio.removeAttribute('src'); _gmAudio.load(); }
    this.relayMode = false;
    this._relayUrl = null;
    this._loop = null;
    this.playing = false; this.track = null; this.duration = 0;
    LMMini.stop();
    if (this._syncEnabled()) LMSocket.emit('stop');
    this._stopProgress();
    this.render(false);
  }

  _prev() {
    // Позицию спрашиваем у плеера: при закрытом окне она не обновляется
    if (this.track && this._readPosition() > 3) { this._seekTo(0); return; }
    const i = this.shuffle ? Math.floor(Math.random() * this.queue.length) : Math.max(0, this.trackIdx - 1);
    this._playIdx(i);
  }

  _next() {
    let i = this.shuffle ? (this._shuffleNext ?? this._pickShuffled()) : this.trackIdx + 1;
    if (!this.shuffle && i >= this.queue.length) { if (this.repeat) i = 0; else return this._stop(); }
    this._playIdx(i);
  }

  _getFoundryVol() {
    try { return game.settings.get('core', 'globalPlaylistVolume') ?? 1; } catch { return 1; }
  }

  // Ползунок GM громкости для всех игроков
  _setGMVolume(vol) {
    this.gmVolume = Math.max(0, Math.min(1, vol));
    localStorage.setItem('lm-gm-vol', this.gmVolume);
    // Обновляем подпись в реальном времени без перерисовки
    const el = this.element instanceof HTMLElement ? this.element : this.element?.[0];
    el?.querySelector('#lm-gm-vol-pct') && (el.querySelector('#lm-gm-vol-pct').textContent = Math.round(this.gmVolume * 100) + '%');
    // Транслируем игрокам
    if (this._syncEnabled()) LMSocket.emit('gmvol', { vol: this.gmVolume });
    LMMini.syncMaster(this.gmVolume);
    // Применяем к своему GM плееру тоже (умножаем на Foundry vol)
    const effective = this.gmVolume * this._getFoundryVol();
    getYTPlayer()?.setVolume?.(Math.round(effective * 100));
    if (_gmAudio) _gmAudio.volume = Math.min(1, effective * this._trackGain());
  }

  // Вызывается из main.mjs когда GM двигает ползунок "Музыка"
  applyFoundryVolume(vol) {
    // GM плеер: Foundry vol * gmVolume
    const effective = vol * this.gmVolume;
    getYTPlayer()?.setVolume?.(Math.round(effective * 100));
    if (_gmAudio) _gmAudio.volume = Math.min(1, effective * this._trackGain());
  }

  _seekTo(pct) {
    if (this._loadingId) return; // в плеере пока прежний трек
    const dur = this.duration
      || (this.relayMode ? getGMAudio().duration : getYTPlayer()?.getDuration?.())
      || 0;
    if (!dur) return;
    const pos = Math.max(0, Math.min(1, pct)) * dur;
    this.position = pos;
    if (this.relayMode) { try { getGMAudio().currentTime = pos; } catch {} }
    else getYTPlayer()?.seekTo?.(pos, true);
    if (this._syncEnabled()) LMSocket.emit('seek', { pos });
    this._updateProgressBar();
  }

  // ── YT Events ─────────────────────────────────────────────────────────────
  _onYTState(e) {
    if (this.relayMode) return; // трек идёт через сервер — YT-плеер заглушён
    if (this._loadingId) return; // это прежний, новый ещё качается
    if (e.data === 0) { // ended
      if (this.repeat) {
        getYTPlayer()?.seekTo(0);
        getYTPlayer()?.playVideo();
        if (this._syncEnabled() && this.track) LMSocket.emit('play', this._playPayload(0));
      }
      else this._next();
    } else if (e.data === 1) { // playing
      this.playing  = true;
      this.duration = getYTPlayer()?.getDuration?.() || 0;
      this._skippedIds?.clear(); // сбрасываем счётчик пропущенных при успехе
      this._errorHandling = false;
      this._startProgress();
      this._updatePlayBtn();
    } else if (e.data === 2) { // paused
      this.playing = false;
      this._stopProgress();
      this._updatePlayBtn();
    }
  }

  _onYTError(e) {
    // Трек идёт через сервер или ещё качается — ошибки YT не интересны
    if (this.relayMode || this._loadingId) return;
    // Защита от одновременных вызовов
    if (this._errorHandling) return;
    LMLog.add('error', { id: this.track?.id, mode: 'yt', code: e.data });
    this._errorHandling = true;

    const name = this.track?.displayTitle || this.track?.title || 'Unknown';
    const embed = this._botFailed && this._botFailed === this.track?.id ? L('ErrEmbedBot') : L('ErrEmbed');
    const msgs = { 150: embed, 101: embed, 100: L('ErrUnavailable') };

    // Инициализируем список пропущенных если нет
    if (!this._skippedIds) this._skippedIds = new Set();
    if (this.track?.id) this._skippedIds.add(this.track.id);

    // Если пропустили все треки — останавливаемся
    if (this._skippedIds.size >= this.queue.length) {
      this._skippedIds.clear();
      this._errorHandling = false;
      ui.notifications.error(L('AllTracksBlocked'));
      this._stop();
      return;
    }

    ui.notifications.warn(LF('TrackSkip', { name, reason: msgs[e.data] || LF('ErrCode', { code: e.data }) }));

    // Задержка перед следующим треком — предотвращает быстрый цикл
    this._nextLater();
  }

  // ── Радио по треку ────────────────────────────────────────────────────────
  //
  // Собирает radio.mjs через помощника, как в приложениях: ближний круг
  // (микс YouTube) играет сразу, дальний (другие исполнители) вплетается
  // через полминуты. Список радио встаёт на место поиска.

  _startRadio() {
    if (!this.track) return ui.notifications.info(L('RadioNoTrack'));
    if (this.track.source && this.track.source !== 'youtube') return ui.notifications.info(L('RadioNoTrack'));
    const seed = {
      id: this.track.id,
      title: this.track.displayTitle || this.track.title || this.track.id,
      artist: this.track.artist || '',
    };
    LMLog.add('radio', { id: seed.id, title: seed.title });
    const say = (key, data, kind) => ui.notifications[kind]?.(LF(key, data));
    startRadio(seed, this, say);
  }

  /** Радио собралось: очередь — оно, затравка первой. Играющая затравка не перезапускается. */
  radioQueue(queue, seed) {
    this.queueFrom = null;
    this._skippedIds?.clear();
    this._showRadio(queue, seed.title);
    if (this.track?.id === seed.id) {
      this.queue = [this.track, ...queue.slice(1)];
      this.trackIdx = 0;
      this._shuffleNext = null;
      if (this.relayMode) this._prefetchNext(this.track.id);
    } else {
      this.queue = queue;
      PlayerReceiver.stop();
      this._playIdx(0);
    }
  }

  /** Дальний круг: очередь пересобрана вокруг играющего. */
  radioWiden(queue) {
    if (!this.track) return;
    this.queue = [this.track, ...queue.slice(1)];
    this.trackIdx = 0;
    this._shuffleNext = null;
    if (this.relayMode) this._prefetchNext(this.track.id);
    if (this.searchMode && this.radioView) this._showRadio(this.queue, this.radioView);
  }

  _showRadio(queue, title) {
    this._searchSeq++;
    this.searchMode = true;
    this.searchResults = [...queue];
    this.radioView = title;
    this._scrollTop = true;
    this.render(false);
    this._syncCacheState();
  }

  // ── Search ────────────────────────────────────────────────────────────────
  async _search(q) {
    if (!q?.trim()) return;
    const seq = ++this._searchSeq;
    try {
      const found = await YouTubeAPI.search(q);
      if (seq !== this._searchSeq) return; // уже ищут другое или открыли плейлист
      this.searchMode = true;
      this.radioView = null;
      this.searchResults = found;
      this._scrollTop = true;
      this.render(false);
      this._syncCacheState();
    } catch (e) { ui.notifications.error(LF('SearchFailed', { error: e.message })); }
  }

  // ── Rename ────────────────────────────────────────────────────────────────
  async _renameTrack(i) {
    const pool  = this.searchMode ? this.searchResults : this.tracks;
    const track = pool[i];
    if (!track) return;
    const cur = LMSettings.getTrackName(track.id) || track.title;
    let name;
    if (foundry.applications?.api?.DialogV2) {
      const esc = (s) => foundry.utils.escapeHTML(String(s || ''));
      name = await foundry.applications.api.DialogV2.prompt({
        window: { title: L('RenameTrack') },
        content: `<div style="padding:8px">
          <label>${L('NewName')}</label>
          <input type="text" name="name" value="${esc(cur)}" style="width:100%;margin-top:4px;background:#1a1a24;border:1px solid #2a2a3e;color:#e8e0d0;padding:5px 8px;border-radius:4px;" autofocus>
          <div style="margin-top:6px;font-size:11px;color:#8a8270;">${L('Original')} ${esc(track.title)}</div>
        </div>`,
        ok: { callback: (event) => event.target.closest('form')?.querySelector('[name=name]')?.value?.trim() ?? event.target.form?.name?.value?.trim() ?? '' }
      }).catch(() => null);
    } else {
      name = await Dialog.prompt({
        title: L('RenameTrack'),
        content: `<div class="form-group"><label>${L('NewName')}</label><input type="text" id="rn" value="${cur}" style="width:100%"></div><p style="font-size:11px;color:#8a8270;">${L('Original')} ${track.title}</p>`,
        callback: h => h.find('#rn').val()?.trim(),
        rejectClose: false
      }).catch(() => null);
    }
    if (name === null || name === undefined) return;
    LMSettings.setTrackName(track.id, name || null);
    const hasCustom = !!LMSettings.getTrackName(track.id);
    track.displayTitle = hasCustom ? LMSettings.getTrackName(track.id) : track.title;
    track.isRenamed = hasCustom;
    // Обновить DOM напрямую
    const el = this.element instanceof HTMLElement ? this.element : this.element?.[0];
    const nameEl = el?.querySelector(`.lm-track[data-i="${i}"] .lm-track-name`);
    if (nameEl) { nameEl.textContent = track.displayTitle; nameEl.classList.toggle('lm-renamed', hasCustom); }
    this._nameFiles(); // файл — под новым названием
  }

  // ── Progress ──────────────────────────────────────────────────────────────
  _startProgress() {
    this._stopProgress();
    this._progressInterval = setInterval(() => {
      if (this.seeking) return;
      this._readPosition();
      this._updateProgressBar();
    }, 500);
  }

  _stopProgress() { clearInterval(this._progressInterval); this._progressInterval = null; }

  /** Где сейчас играющий трек — спрашивает сам плеер. */
  _readPosition() {
    if (this._loadingId) return this.position = 0; // в плеере пока прежний трек
    if (this.relayMode) {
      const a = getGMAudio();
      this.position = loopAt(a.currentTime || 0, this._loop);
      this.duration = this._loop ? loopLength(this._loop) : a.duration || this.duration;
    } else {
      const p = getYTPlayer();
      if (p?.getCurrentTime) {
        this.position = p.getCurrentTime() || 0;
        this.duration = p.getDuration?.() || this.duration;
      }
    }
    return this.position;
  }

  _updateProgressBar() {
    const el = this.element instanceof HTMLElement ? this.element : this.element?.[0];
    if (!el) return;
    const pct = this.duration > 0 ? (this.position / this.duration) * 100 : 0;
    el.querySelector('#lm-progress-fill')?.style && (el.querySelector('#lm-progress-fill').style.width = pct + '%');
    el.querySelector('#lm-time-cur') && (el.querySelector('#lm-time-cur').textContent = this._fmt(this.position));
    el.querySelector('#lm-time-tot') && (el.querySelector('#lm-time-tot').textContent = this._fmt(this.duration));
  }

  _updateProgressUI(pct) {
    const el = this.element instanceof HTMLElement ? this.element : this.element?.[0];
    if (!el) return;
    el.querySelector('#lm-progress-fill')?.style && (el.querySelector('#lm-progress-fill').style.width = (pct * 100) + '%');
    el.querySelector('#lm-time-cur') && (el.querySelector('#lm-time-cur').textContent = this._fmt(pct * this.duration));
  }

  _updatePlayBtn() {
    LMMini.setPlaying(this.playing);
    const el = this.element instanceof HTMLElement ? this.element : this.element?.[0];
    const icon = el?.querySelector('#lm-play-pause i');
    if (icon) { icon.className = 'fas ' + (this.playing ? 'fa-pause' : 'fa-play'); }
  }

  _updateNowPlaying() {
    const t = this.track;
    if (t) LMMini.update({ title: t.displayTitle || t.title || '', playing: true });
    const el = this._el();
    if (!el) return;

    // Все части плашки есть в разметке всегда — переключаем видимость.
    // Раньше здесь только заполнялись существующие элементы, и при первом же
    // треке после открытия окна в DOM была лишь надпись «ничего не играет»:
    // заполнять было нечего, и она так и висела до следующей перерисовки.
    const show = (sel, on) => el.querySelector(sel)?.toggleAttribute('hidden', !on);
    show('.lm-no-track',  !t);
    show('.lm-np-info',   !!t);
    show('img.lm-np-art', !!t?.albumArt);
    show('.lm-np-art-ph', !!t && !t.albumArt);
    if (!t) return;

    const art = el.querySelector('img.lm-np-art');
    if (art && t.albumArt) art.src = t.albumArt;
    el.querySelector('.lm-np-title')  && (el.querySelector('.lm-np-title').textContent  = t.displayTitle || t.title || '');
    el.querySelector('.lm-np-artist') && (el.querySelector('.lm-np-artist').textContent = t.artist || '');
    // По идентификатору, а не по номеру: в окне может быть открыт не тот список, что играет
    el.querySelectorAll('.lm-track').forEach(row => row.classList.toggle('active', row.dataset.id === t.id));
  }

  _fmt(s) { s = Math.floor(s || 0); return `${Math.floor(s/60)}:${(s%60).toString().padStart(2,'0')}`; }

  // ── Сводка с приложением на ПК ────────────────────────────────────────────

  /**
   * Сводка поменяла свои списки. Открытый список мог измениться прямо под
   * руками, а мог и исчезнуть — удалили на телефоне. Поиск и очередь при
   * этом не сбиваются (см. _afterLibraryChange).
   */
  _afterLibrarySync(change) {
    this._afterLibraryChange();
    if (this.rendered && (change.added || change.removed)) {
      ui.notifications.info(LF('HubSynced', { added: change.added, removed: change.removed }));
    }
  }

  // ── Забор библиотеки с телефона ───────────────────────────────────────────
  // Телефон — источник, модуль — приёмник; почему так, см. phone.mjs.

  async _fromPhone() {
    const form = await this._phoneForm(
      LMSettings.get('phoneAddress') || '',
      LMSettings.get('phoneToken') || ''
    );
    if (!form) return;

    let address = LMPhone.normalize(form.address);
    if (!address) return ui.notifications.warn(L('PhoneNoAddress'));
    LMSettings.set('phoneAddress', address);
    LMSettings.set('phoneToken', form.token);

    let remote = null;
    try {
      remote = await LMPhone.pull(address, form.token);
    } catch (e) {
      // Не ответил — чаще всего роутер выдал телефону другой адрес.
      // Код при этом прежний, поэтому переспрашивать его не надо
      if (!(await this._phoneAsk(L('PhoneSearchAsk'), `${e.message}<br><br>${L('PhoneSearchWhy')}`))) return;
      ui.notifications.info(L('PhoneSearching'));
      const found = await LMPhone.find(address);
      if (!found) return ui.notifications.warn(L('PhoneNotFound'));
      address = found;
      LMSettings.set('phoneAddress', address);
      ui.notifications.info(LF('PhoneFound', { address }));
      try {
        remote = await LMPhone.pull(address, form.token);
      } catch (again) {
        return ui.notifications.error(again.message);
      }
    }

    let plan = LMPhone.plan(remote, LMSettings.getCustomPlaylists());
    if (LMPhone.empty(plan)) return ui.notifications.info(L('PhoneNothingNew'));
    // Пока окно открыто, сводка с ПК могла поменять списки: считаем заново
    // и, если уйдёт больше показанного, спрашиваем ещё раз
    for (let shown = null; ;) {
      if (!(await this._phoneConfirm(plan))) return;
      shown = plan;
      plan = LMPhone.plan(remote, LMSettings.getCustomPlaylists());
      if (plan.removed <= shown.removed) break;
    }
    if (LMPhone.empty(plan)) return ui.notifications.info(L('PhoneNothingNew'));

    LMPhone.apply(plan);
    // Открытый список мог измениться прямо под руками — перечитываем
    this._afterLibraryChange();
    ui.notifications.info(LF('PhoneDone', { added: plan.added, removed: plan.removed }));
  }

  /** Окно с адресом и кодом. null — передумали. */
  async _phoneForm(address, token) {
    const esc = (s) => foundry.utils.escapeHTML(String(s || ''));
    const style = 'width:100%;margin-top:4px;background:#1a1a24;border:1px solid #2a2a3e;color:#e8e0d0;padding:5px 8px;border-radius:4px;';
    const content = `<div style="padding:8px">
      <p style="margin:0 0 8px;opacity:.75;font-size:12px">${L('PhoneHint')}</p>
      <label>${L('PhoneAddress')}</label>
      <input type="text" name="address" value="${esc(address)}" placeholder="192.168.1.42:8780" style="${style}" autofocus>
      <label style="display:block;margin-top:8px">${L('PhoneToken')}</label>
      <input type="text" name="token" value="${esc(token)}" style="${style}">
    </div>`;
    const read = (root) => ({
      address: root?.querySelector('[name=address]')?.value?.trim() ?? '',
      token:   root?.querySelector('[name=token]')?.value?.trim() ?? ''
    });

    if (foundry.applications?.api?.DialogV2) {
      return await foundry.applications.api.DialogV2.prompt({
        window: { title: L('FromPhone') },
        content,
        // Поля ищем в самом окне: event.target — нажатая кнопка, и
        // closest('form') от неё в разных версиях доходит не всегда
        ok: {
          label: L('PhoneTake'),
          callback: (event, button, dialog) =>
            read(dialog?.element ?? event.target?.closest('form') ?? event.target?.form)
        }
      }).catch(() => null);
    }
    return await Dialog.prompt({
      title: L('FromPhone'), content, label: L('PhoneTake'),
      callback: h => read(h[0] ?? h)
    }).catch(() => null);
  }

  /**
   * Показывает, что именно изменится, и ждёт согласия.
   *
   * Без этого окна перенос был бы опасен: список здесь становится точно
   * таким же, как на телефоне, а значит что-то может и пропасть.
   */
  async _phoneConfirm(plan) {
    const esc = (s) => foundry.utils.escapeHTML(String(s || ''));
    const rows = plan.lists
      .filter(l => l.isNew || l.added || l.removed)
      .map(l => {
        const marks = [];
        if (l.added)   marks.push(`<span style="color:#7ac77a">+${l.added}</span>`);
        if (l.removed) marks.push(`<span style="color:#d08a8a">&minus;${l.removed}</span>`);
        const tag = l.isNew ? ` <em style="opacity:.6">${L('PhoneNewList')}</em>` : '';
        return `<li>${esc(l.name)}${tag} ${marks.join(' ')}</li>`;
      }).join('');
    const notes = [];
    if (plan.renames.length) notes.push(LF('PhoneRenames', { n: plan.renames.length }));
    if (plan.untouched)      notes.push(LF('PhoneUntouched', { n: plan.untouched }));
    const content = `<div style="padding:8px">
      <p style="margin:0 0 6px">${LF('PhoneFrom', { device: esc(plan.device) })}</p>
      <ul style="margin:0 0 8px 16px">${rows}</ul>
      ${notes.length ? `<p style="opacity:.75;font-size:12px;margin:0">${notes.join('<br>')}</p>` : ''}
    </div>`;
    return this._phoneAsk(L('PhoneApply'), content);
  }

  /** Да/нет поверх окна модуля — в v14 и в старых оно зовётся по-разному. */
  async _phoneAsk(title, content) {
    if (foundry.applications?.api?.DialogV2) {
      return await foundry.applications.api.DialogV2.confirm({
        window: { title }, content, modal: true
      }).catch(() => false);
    }
    return await Dialog.confirm({ title, content }).catch(() => false);
  }

  close(options = {}) {
    this._stopProgress();
    // НЕ обнуляем _instance — иначе next/prev перестают работать когда окно закрыто
    // Инстанс живёт всю сессию, хранит треки и состояние плеера
    return super.close(options);
  }
}

// Кнопки мини-плеера у ГМ (см. mini-player.mjs — он не импортирует app.mjs сам)
LMMini.gmControls = {
  prev:   () => LMApp._instance?._prev(),
  next:   () => LMApp._instance?._next(),
  toggle: () => LMApp._instance?._togglePlay(),
  master: (v) => LMApp._instance?._setGMVolume(v),
};
