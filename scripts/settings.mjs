/**
 * Lazy Music — Settings
 * Все критичные данные хранятся в localStorage
 */

const MODULE_ID = 'lazy-music';

const LS = {
  YT_KEY:       'lazy-music-youtube-api-key',
  YT_PLAYLISTS: 'lazy-music-playlists-youtube',
  TRACK_NAMES:  'lazy-music-track-names',
  FAB_POS:      'lazy-music-fab-pos',
  SERVER_URL:   'lazy-music-server-url',
  CUSTOM_PLS:   'lazy-music-custom-playlists',
  OFFLINE:      'lazy-music-offline',
  PHONE_ADDR:   'lazy-music-phone-address',
  PHONE_TOKEN:  'lazy-music-phone-token',
  BACKUPS:      'lazy-music-backups',
};

const BACKUPS_KEEP = 5;

/** Имена списков сравниваются без регистра и краевых пробелов — как в центре на ПК. */
export const normName = n => String(n ?? '').trim().toLowerCase();

export { MODULE_ID, LS };

export class LMSettings {
  /**
   * Кому сказать о правке своих списков и названий — сводке с приложением
   * на ПК (hub.mjs). Правки, которые сама сводка и вносит, идут молча.
   */
  static onLibraryChange = null;
  static _quiet = false;

  static _changed() {
    if (!this._quiet) this.onLibraryChange?.();
  }

  static quietly(fn) {
    this._quiet = true;
    try { fn(); } finally { this._quiet = false; }
  }

  static register() {
    // Foundry settings — только для отображения в UI настроек.
    // ВАЖНО: ключи API и токены — scope 'client'. World-настройки реплицируются
    // на ВСЕХ клиентов, и любой игрок мог бы прочитать секреты GM через консоль.
    const defs = [
      ['youtubeApiKey',    String,  '',    true,  'client', 'LAZYMUSIC.Settings.YouTubeApiKey',    'LAZYMUSIC.Settings.YouTubeApiKeyHint'],
      ['serverUrl',        String,  '',    true,  'client', 'LAZYMUSIC.Settings.ServerUrl',        'LAZYMUSIC.Settings.ServerUrlHint'],
      ['syncToPlayers',    Boolean, true,  true,  'world',  'LAZYMUSIC.Settings.SyncToPlayers',    'LAZYMUSIC.Settings.SyncToPlayersHint'],
      // Сводка своих списков с приложением на ПК — у каждого мира своя:
      // пробный мир не должен сводиться с настоящей библиотекой
      ['hubSync',          Boolean, true,  true,  'world',  'LAZYMUSIC.Settings.HubSync',          'LAZYMUSIC.Settings.HubSyncHint'],
      // Обход замедления YouTube в помощнике (server/dpi.mjs) — помощник свой
      // у каждого компьютера Мастера, поэтому и настройка своя
      ['dpiBypass',        Boolean, false, true,  'client', 'LAZYMUSIC.Settings.DpiBypass',        'LAZYMUSIC.Settings.DpiBypassHint'],
      // Телефон настраивается в своём окне, а не здесь: адрес и код человек
      // переписывает с экрана телефона разом, и разносить их по двум местам
      // незачем. config: false — в общем списке настроек их не показываем
      ['phoneAddress',     String,  '',    false, 'client', 'LAZYMUSIC.Settings.PhoneAddress',     'LAZYMUSIC.Settings.PhoneAddressHint'],
      ['phoneToken',       String,  '',    false, 'client', 'LAZYMUSIC.Settings.PhoneToken',       'LAZYMUSIC.Settings.PhoneTokenHint'],
    ];
    for (const [key, type, def, config, scope, name, hint] of defs) {
      game.settings.register(MODULE_ID, key, {
        name,
        hint,
        scope, config, type, default: def,
        onChange: (v) => {
          this._lsSet(key, v);
          if (key === 'syncToPlayers') Hooks.callAll('lazyMusicSync', v);
        }
      });
    }
  }

  /**
   * Одноразовая миграция: раньше секреты лежали в world-настройках и были
   * видны всем игрокам. Переносим значения в client-хранилище GM и удаляем
   * Setting-документы из БД мира, чтобы они перестали реплицироваться.
   * Вызывается из ready-хука только на клиенте GM.
   */
  static async migrateWorldSecrets() {
    if (!game.user.isGM) return;
    const worldStorage = game.settings.storage.get('world');
    if (!worldStorage) return;
    const secretKeys = ['youtubeApiKey', 'spotifyClientId', 'spotifyRedirectUri', 'spotifyToken'];
    for (const key of secretKeys) {
      const doc = worldStorage.find(s => s.key === `${MODULE_ID}.${key}`);
      if (!doc) continue;
      try {
        const val = JSON.parse(doc.value);
        if (val && key === 'youtubeApiKey') {
          const k = this._lsKey(key);
          if (k && localStorage.getItem(k) === null) localStorage.setItem(k, val);
        }
      } catch { /* битое значение — просто удаляем */ }
      await doc.delete();
      console.log(`Lazy Music | Миграция: world-настройка "${key}" перенесена в client-scope и удалена из мира`);
    }
  }

  static _lsKey(key) {
    return {
      youtubeApiKey: LS.YT_KEY, serverUrl: LS.SERVER_URL,
      phoneAddress: LS.PHONE_ADDR, phoneToken: LS.PHONE_TOKEN
    }[key];
  }

  static _lsSet(key, val) {
    const k = this._lsKey(key);
    if (k) localStorage.setItem(k, typeof val === 'boolean' ? String(val) : val);
  }

  static get(key) {
    const k = this._lsKey(key);
    if (k) {
      const v = localStorage.getItem(k);
      if (v !== null) return v;
    }
    try { return game.settings.get(MODULE_ID, key); } catch { return null; }
  }

  static async set(key, value) {
    this._lsSet(key, value);
    try { return await game.settings.set(MODULE_ID, key, value); } catch {}
  }

  // ── Плейлисты ─────────────────────────────────────────────────────────────
  static getPlaylists() {
    try { return JSON.parse(localStorage.getItem(LS.YT_PLAYLISTS) || '[]'); } catch { return []; }
  }

  static savePlaylists(list) {
    localStorage.setItem(LS.YT_PLAYLISTS, JSON.stringify(list));
  }

  static addPlaylist(playlist) {
    const list = this.getPlaylists();
    if (!list.find(p => p.id === playlist.id)) {
      list.push(playlist);
      this.savePlaylists(list);
    }
  }

  static removePlaylist(id) {
    this.savePlaylists(this.getPlaylists().filter(p => p.id !== id));
  }

  // ── Свои плейлисты (собираются вручную, например из поиска) ──────────────
  // Формат: [{ id: 'custom-…', name, tracks: [{id,title,artist,albumArt,source}] }]

  /**
   * Новый идентификатор списка.
   *
   * Раньше это было просто время в миллисекундах. Пока списки заводили
   * руками по одному, этого хватало; перенос с телефона заводит их в цикле,
   * и все попадают в одну миллисекунду. Списки с одинаковым идентификатором
   * выглядят по-разному, но открывается только первый — остальные ищутся по
   * тому же ключу, — а удаление сносит разом все. Отсюда случайный хвост и
   * явная проверка на совпадение.
   */
  static _freshCustomId(taken = new Set()) {
    let id;
    do {
      id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    } while (taken.has(id));
    return id;
  }

  /**
   * Хранилище не читается. Пустым его считать нельзя: сводка разослала бы
   * «всё удалено» на ПК и телефон. Сырое откладывается в `…-bad`, сводка
   * до перезагрузки стоит (hub.mjs), Мастеру — одно предупреждение.
   */
  static broken = false;

  static _unreadable(key, raw) {
    if (!this.broken) {
      try { if (localStorage.getItem(`${key}-bad`) === null) localStorage.setItem(`${key}-bad`, raw); } catch {}
      console.error(`Lazy Music | хранилище ${key} не читается, сырое отложено в ${key}-bad`);
      try { ui.notifications?.error(game.i18n.format('LAZYMUSIC.StorageBroken', { key })); } catch {}
    }
    this.broken = true;
  }

  static _readJson(key, fallback, valid) {
    const raw = localStorage.getItem(key);
    if (raw === null || raw === '') return fallback;
    try {
      const v = JSON.parse(raw);
      if (valid(v)) return v;
    } catch { /* ниже */ }
    this._unreadable(key, raw);
    return fallback;
  }

  static getCustomPlaylists() {
    const list = this._readJson(LS.CUSTOM_PLS, [], Array.isArray).filter(p => p && typeof p === 'object');
    for (const pl of list) if (!Array.isArray(pl.tracks)) pl.tracks = [];

    // Самолечение: списки, заведённые до этой починки, могли получить
    // одинаковые идентификаторы. Чинится молча и один раз — человеку
    // незачем знать, что у него внутри хранилища
    const seen = new Set();
    let fixed = false;
    for (const pl of list) {
      if (!pl.id || seen.has(pl.id)) {
        pl.id = this._freshCustomId(seen);
        fixed = true;
      }
      seen.add(pl.id);
    }

    // Одинаковые имена: центр на ПК сводит списки по имени и оставил бы
    // только первый — второй пропал бы вместе с треками. Второй получает
    // имя «Имя (2)» и уезжает в сводку как новый список
    const names = new Set();
    for (const pl of list) {
      let name = String(pl.name ?? '').trim() || game.i18n.localize('LAZYMUSIC.NewCustomPlaylist');
      if (names.has(normName(name))) name = this._uniqueName(name, names);
      if (name !== pl.name) { pl.name = name; fixed = true; }
      names.add(normName(name));
    }

    if (fixed) {
      this.saveCustomPlaylists(list);
      console.log('Lazy Music | одинаковые идентификаторы или имена своих списков починены');
    }
    return list;
  }

  /** «Имя», а занято — «Имя (2)», «Имя (3)»… */
  static _uniqueName(name, taken) {
    const whole = String(name).trim();
    // «Лучшее (2024)» — имя, а не номер: свободное не трогаем
    if (!taken.has(normName(whole))) return whole;
    const base = whole.replace(/ \(\d+\)$/, '');
    if (!taken.has(normName(base))) return base;
    for (let n = 2; ; n++) {
      const next = `${base} (${n})`;
      if (!taken.has(normName(next))) return next;
    }
  }

  /** Свой список с таким именем (без регистра и краевых пробелов). */
  static findCustomByName(name) {
    const k = normName(name);
    return k ? this.getCustomPlaylists().find(p => normName(p.name) === k) ?? null : null;
  }

  // ── Копии перед заменой ───────────────────────────────────────────────────
  //
  // Перед тем как сводка, перенос с телефона или кнопка что-то удалят из своих
  // списков, прежний вид откладывается. Пять последних; вернуть —
  // game.modules.get('lazy-music').api.restoreBackup(0) в консоли (0 — свежая).

  static backups() {
    try { const v = JSON.parse(localStorage.getItem(LS.BACKUPS) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
  }

  static backup(reason) {
    if (this.broken) return;
    const entry = { t: Date.now(), reason, playlists: this.getCustomPlaylists(), names: this.getTrackNames() };
    const list = [entry, ...this.backups()].slice(0, BACKUPS_KEEP);
    // Не влезло в хранилище — старые уходят, свежая остаётся
    while (list.length) {
      try { localStorage.setItem(LS.BACKUPS, JSON.stringify(list)); return; } catch { list.pop(); }
    }
    console.warn('Lazy Music | копия своих списков не поместилась в хранилище');
  }

  /**
   * Возвращает пропавшее из копии: списки, которых нет, — целиком, в
   * оставшиеся — недостающие треки, названия — недостающие. Ничего не
   * удаляет, поэтому в сводку уходит только добавленное.
   * @returns {{lists:number, tracks:number}|null}
   */
  static restoreBackup(i = 0) {
    const b = this.backups()[i];
    if (!b) return null;
    const list = this.getCustomPlaylists();
    const taken = new Set(list.map(p => p.id));
    let lists = 0, tracks = 0;
    for (const old of b.playlists ?? []) {
      const here = list.find(p => normName(p.name) === normName(old.name));
      if (!here) {
        const id = this._freshCustomId(taken);
        taken.add(id);
        list.push({ ...old, id, tracks: [...(old.tracks ?? [])] });
        lists++; tracks += old.tracks?.length ?? 0;
        continue;
      }
      const ids = new Set(here.tracks.map(t => t.id));
      for (const t of old.tracks ?? []) if (!ids.has(t.id)) { here.tracks.push(t); tracks++; }
    }
    this.saveCustomPlaylists(list);
    const names = this.getTrackNames();
    let named = false;
    for (const [id, n] of Object.entries(b.names ?? {})) if (!names[id]) { names[id] = n; named = true; }
    if (named) this.setTrackNames(names);
    return { lists, tracks };
  }

  static saveCustomPlaylists(list) {
    localStorage.setItem(LS.CUSTOM_PLS, JSON.stringify(list));
    this._changed();
  }

  /** Новый список; имя занято — получит «Имя (2)». */
  static createCustomPlaylist(name) {
    const list = this.getCustomPlaylists();
    const wanted = String(name ?? '').trim() || game.i18n.localize('LAZYMUSIC.NewCustomPlaylist');
    const pl = {
      id: this._freshCustomId(new Set(list.map(p => p.id))),
      name: this._uniqueName(wanted, new Set(list.map(p => normName(p.name)))),
      tracks: []
    };
    list.push(pl);
    this.saveCustomPlaylists(list);
    return pl;
  }

  static deleteCustomPlaylist(id) {
    this.saveCustomPlaylists(this.getCustomPlaylists().filter(p => p.id !== id));
  }

  /** Возвращает true, если трек добавлен (false — уже был в плейлисте). */
  static addTrackToCustomPlaylist(plId, track) {
    const list = this.getCustomPlaylists();
    const pl = list.find(p => p.id === plId);
    if (!pl || pl.tracks.some(t => t.id === track.id)) return false;
    pl.tracks.push({
      id: track.id, title: track.title, artist: track.artist || '',
      albumArt: track.albumArt || '', source: track.source || 'youtube'
    });
    this.saveCustomPlaylists(list);
    return true;
  }

  static removeTrackFromCustomPlaylist(plId, trackId) {
    const list = this.getCustomPlaylists();
    const pl = list.find(p => p.id === plId);
    if (!pl) return;
    pl.tracks = pl.tracks.filter(t => t.id !== trackId);
    this.saveCustomPlaylists(list);
  }

  // ── Переименования треков ─────────────────────────────────────────────────
  static getTrackNames() {
    return this._readJson(LS.TRACK_NAMES, {}, v => !!v && typeof v === 'object' && !Array.isArray(v));
  }

  static getTrackName(id) { return this.getTrackNames()[id] || null; }

  static setTrackName(id, name) {
    const map = this.getTrackNames();
    if (name) map[id] = name; else delete map[id];
    localStorage.setItem(LS.TRACK_NAMES, JSON.stringify(map));
    this._changed();
  }

  /** Все названия разом — их приносит сводка с ПК. */
  static setTrackNames(map) {
    localStorage.setItem(LS.TRACK_NAMES, JSON.stringify(map ?? {}));
    this._changed();
  }
}
