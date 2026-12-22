/**
 * Lazy Music — «Скачать плейлист», как на телефоне и ПК.
 *
 * Отмеченный плейлист качается помощником в тот же кэш, по одному треку,
 * и новые треки своих плейлистов докачиваются сами. Чистка кэша (1,5 ГБ)
 * эти треки не трогает: их список помощник получает через /api/cache/keep.
 * Сняли отметку — докачка останавливается, скачанное остаётся.
 *
 * Помощника нет — ждём: следующее открытие окна попробует снова.
 */

import { LMSettings, LS } from './settings.mjs';
import { LMCache } from './cache.mjs';

const HELPER = 'http://127.0.0.1:8766';
const PAUSE = 1500;
const STREAK = 3;
const BREAK = 5 * 60_000;
const BREAK_MAX = 60 * 60_000;
const BOT_WAIT = 60_000;

const wait = ms => new Promise(r => setTimeout(r, ms));

export const LMOffline = {
  /** Ролик не скачался за этот запуск — до нового включения не берём. */
  failed: new Set(),
  busy: false,
  /** Кому сказать, что трек скачался. */
  onCached: null,

  /** Отмеченные: id плейлиста → треки (у своих берутся свежие из библиотеки). */
  _read() {
    try { return JSON.parse(localStorage.getItem(LS.OFFLINE) || '{}'); } catch { return {}; }
  },

  _write(map) { localStorage.setItem(LS.OFFLINE, JSON.stringify(map)); },

  isOn(id) { return Object.hasOwn(this._read(), id); },

  /** Есть ли что докачивать. */
  toggle(id, tracks = []) {
    const map = this._read();
    const on = !Object.hasOwn(map, id);
    if (on) {
      map[id] = tracks.map(t => ({ id: t.id, title: t.title || '', artist: t.artist || '' }));
      this.failed.clear();
    } else {
      delete map[id];
    }
    this._write(map);
    this._kept = null;
    if (on) { this._round++; this.kick(); } else this._keep();
    return on;
  },

  /** Список YouTube перечитали — в нём могли появиться новые треки. */
  seen(id, tracks) {
    const map = this._read();
    if (!Object.hasOwn(map, id) || id.startsWith('custom-')) return;
    map[id] = tracks.map(t => ({ id: t.id, title: t.title || '', artist: t.artist || '' }));
    this._write(map);
    this.kick();
  },

  /**
   * Все треки отмеченных плейлистов. Удалённый свой плейлист забывается —
   * но не при битом хранилище: там «списка нет» значит «не прочитали».
   */
  tracks() {
    const map = this._read();
    const custom = LMSettings.getCustomPlaylists();
    const out = new Map();
    let changed = false;
    for (const [id, stored] of Object.entries(map)) {
      let list = stored;
      if (id.startsWith('custom-')) {
        const pl = custom.find(p => p.id === id);
        if (!pl) { if (!LMSettings.broken) { delete map[id]; changed = true; } continue; }
        list = pl.tracks;
      } else if (!LMSettings.getPlaylists().some(p => p.id === id)) {
        delete map[id]; changed = true; continue;
      }
      for (const t of list ?? []) if (!out.has(t.id)) out.set(t.id, t);
    }
    if (changed) this._write(map);
    return [...out.values()];
  },

  _round: 0,
  _kept: null,

  /** Сказать помощнику, чего не стирать. false — помощника нет (или он старый). */
  async _keep() {
    // Хранилище не читается — помощнику не говорим: укороченный список
    // отдал бы скачанные плейлисты под чистку кэша
    if (LMSettings.broken) return false;
    const ids = this.tracks().map(t => t.id);
    const key = ids.join(',');
    if (key === this._kept) return true;
    try {
      const res = await fetch(`${HELPER}/api/cache/keep`, { method: 'POST', body: JSON.stringify(ids), signal: AbortSignal.timeout(5000) });
      if (!res.ok) return false;
      this._kept = key;
      return true;
    } catch { return false; }
  },

  async kick() {
    if (this.busy || !Object.keys(this._read()).length) return;
    this.busy = true;
    let streak = 0, pause = BREAK;
    try {
      for (;;) {
        // Библиотека могла поменяться — список каждый раз свежий
        if (!await this._keep()) return;
        const t = this.tracks().find(x => !LMCache.has(x.id) && !this.failed.has(x.id));
        if (!t) return;
        const own = LMSettings.getTrackName(t.id);
        const q = new URLSearchParams({ id: t.id, a: t.artist || '', t: t.title || '', nosc: '1', dpi: LMSettings.get('dpiBypass') ? '1' : '0' });
        if (own) q.set('n', own);
        let data;
        try {
          const res = await fetch(`${HELPER}/api/yt/ensure?${q}`);
          data = await res.json().catch(() => ({}));
        } catch { return; }                         // помощник закрылся
        if (data.ready && !data.sc) {
          streak = 0; pause = BREAK;
          LMCache.remember(t.id, data.url);
          this.onCached?.(t.id, data.url);
        } else if (data.bot) {
          await this._rest(BOT_WAIT);               // YouTube просит подождать
          continue;
        } else {
          this.failed.add(t.id);
          console.warn(`Lazy Music | плейлист: ${t.id} не скачался:`, data.error ?? '');
          if (++streak >= STREAK) {
            await this._rest(pause);
            pause = Math.min(pause * 2, BREAK_MAX);
            streak = 0;
          }
        }
        await wait(PAUSE);
      }
    } finally {
      this.busy = false;
    }
  },

  /** Передышка; новое включение её прерывает. */
  async _rest(ms) {
    const round = this._round, till = Date.now() + ms;
    while (Date.now() < till && round === this._round && Object.keys(this._read()).length) await wait(500);
  },
};
