/**
 * Lazy Music — сводка с приложением Lazy Music на этом же компьютере.
 *
 * Приложение на ПК — центр библиотеки: с ним сводится и телефон. Модуль
 * присылает свои списки, получает сведённые и заменяет ими свои. Сводит
 * центр трёхсторонне — по тому, какой библиотека была при прошлой сводке
 * с модулем, — поэтому удаление здесь доезжает до телефона, а добавленное
 * на телефоне — сюда, и ничьи правки не теряются.
 *
 * Сводятся только свои списки (`custom-…`) и свои названия треков.
 * Плейлисты YouTube по ссылке живут только здесь.
 *
 * Приложение слушает `127.0.0.1:8781`. Не запущено — сводка молча
 * пропускается: модуль работает и без него, как раньше.
 */

import { LMSettings } from './settings.mjs';
import { LMEdits } from './edits.mjs';

const BASE = 'http://127.0.0.1:8781';
const WIRE = 2;
const PEER_KEY = 'lazy-music-hub-peer';
const APPLIED_KEY = 'lazy-music-hub-applied';
const LAST_KEY = 'lazy-music-hub-last';

/** Раз в минуту — чтобы лайк с телефона доехал, пока идёт игра. */
const PERIOD = 60_000;
/**
 * Приложение не отвечает — спрашиваем реже: каждый неотвеченный запрос
 * браузер пишет в консоль красной строкой. Правка здесь спрашивает сразу.
 */
const PERIOD_OFFLINE = 5 * 60_000;
/** Пауза после правки: пачка правок — одна сводка. */
const DEBOUNCE = 2_000;
const TIMEOUT = 5_000;

/** Столько списков или треков разом — уже вопрос (как MANY_* в library.rs на ПК). */
const MANY_LISTS = 2;
const MANY_TRACKS = 15;

const norm = n => String(n ?? '').trim().toLowerCase();
const isYouTube = t => !t.source || t.source === 'youtube';

/** Те же названия, порядок не важен: центр отдаёт их по алфавиту. */
const sameNames = (a, b) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every(k => a[k] === b[k]);
};

export const LMHub = {
  online: false,
  busy: false,
  _timer: null,
  _soon: null,
  _again: false,

  get lastSync() { return Number(localStorage.getItem(LAST_KEY) || 0); },

  /** Имя этого модуля для центра. Живёт рядом со списками, в том же хранилище. */
  peer() {
    let id = localStorage.getItem(PEER_KEY);
    if (!id) {
      id = `foundry-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      localStorage.setItem(PEER_KEY, id);
    }
    return id;
  },

  start() {
    if (!game.user.isGM) return;
    LMSettings.onLibraryChange = () => this.soon();
    this._tick('запуск');
  },

  /**
   * Сводить ли сейчас. Выключено в настройках мира — пробный мир не трогает
   * настоящую библиотеку. Хранилище не читается — молчим, иначе пустое
   * уехало бы как «всё удалено».
   */
  enabled() {
    if (!game.user?.isGM || LMSettings.broken) return false;
    return LMSettings.get('hubSync') !== false;
  },

  /**
   * Что пропадёт, если принять сведённое: целые списки, треки из
   * оставшихся, свои названия.
   */
  loss(current, next, names) {
    const now = new Map(next.map(p => [norm(p.name), p]));
    const lists = [];
    let tracks = 0;
    for (const p of current) {
      const n = now.get(norm(p.name));
      if (!n) { lists.push(p.name); continue; }
      const left = new Set(n.tracks.map(t => t.id));
      tracks += p.tracks.filter(t => !left.has(t.id)).length;
    }
    const nameGone = Object.keys(LMSettings.getTrackNames()).filter(id => !(id in names)).length;
    return { lists, tracks, names: nameGone };
  },

  /**
   * Похоже на пропажу данных, а не на правку: так 2026-11-29 пустая
   * песочница унесла пять списков. Те же пороги, что у центра на ПК.
   */
  suspicious(loss, current, next) {
    return loss.lists.length >= MANY_LISTS || loss.tracks >= MANY_TRACKS || loss.names >= MANY_TRACKS
      || (current.some(p => p.tracks.length) && !next.length);
  },

  /**
   * Хранилище не читается — сводки нет, а следующая (после перезагрузки)
   * пойдёт как в первый раз: центр только сложит. Иначе всё, что за это
   * время перезаписало битое, уехало бы на ПК и телефон удалением.
   */
  _unreadable() {
    if (!LMSettings.broken) return false;
    localStorage.setItem(APPLIED_KEY, '0');
    return true;
  },

  /** Спросить Мастера; true — удалить. Подменяется в самопроверке. */
  ask: null,

  async _ask(loss) {
    if (this.ask) return this.ask(loss);
    const esc = s => foundry.utils.escapeHTML(String(s ?? ''));
    const L = k => game.i18n.localize(`LAZYMUSIC.${k}`);
    const parts = [];
    if (loss.lists.length) parts.push(`${game.i18n.format('LAZYMUSIC.HubLossLists', { n: loss.lists.length })}<ul>${loss.lists.map(n => `<li>${esc(n)}</li>`).join('')}</ul>`);
    if (loss.tracks) parts.push(`<p>${game.i18n.format('LAZYMUSIC.HubLossTracks', { n: loss.tracks })}</p>`);
    if (loss.names) parts.push(`<p>${game.i18n.format('LAZYMUSIC.HubLossNames', { n: loss.names })}</p>`);
    const content = `<p>${L('HubLossIntro')}</p>${parts.join('')}<p>${L('HubLossChoice')}</p>`;
    const DV = foundry.applications?.api?.DialogV2;
    if (!DV) return false;
    return DV.wait({
      window: { title: L('HubLossTitle') },
      content,
      modal: true,
      rejectClose: false,
      buttons: [
        { action: 'keep', label: L('HubLossKeep'), icon: 'fas fa-rotate-left', default: true, callback: () => false },
        { action: 'delete', label: L('HubLossDelete'), icon: 'fas fa-trash', callback: () => true },
      ],
    }).then(v => v === true).catch(() => false);
  },

  /** Сводка и следующая по часам — через минуту или, без ответа, через пять. */
  async _tick(reason) {
    clearTimeout(this._timer);
    try {
      await this.sync(reason);
    } catch (e) {
      console.warn('Lazy Music | сводка с ПК:', e);
    } finally {
      // Пока ждали ответа, мог пройти ещё один такт — часы всегда одни
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this._tick('по часам'), this.online ? PERIOD : PERIOD_OFFLINE);
    }
  },

  soon() {
    clearTimeout(this._soon);
    this._soon = setTimeout(() => this._tick('после правки'), DEBOUNCE);
  },

  /** Свои списки в формате центра. Треки не с YouTube в сводку не идут. */
  snapshot() {
    return {
      playlists: LMSettings.getCustomPlaylists().map(p => ({
        name: p.name,
        tracks: (p.tracks ?? []).filter(isYouTube).map(t => ({
          id: t.id, title: t.title || t.id, artist: t.artist || '', art: t.albumArt || ''
        }))
      })),
      names: LMSettings.getTrackNames()
    };
  },

  async sync(reason) {
    // Правка во время сводки не теряется: эта закончится — пойдёт ещё одна
    if (this.busy) { this._again = true; return false; }
    if (!this.enabled()) { this._unreadable(); return false; }
    this.busy = true;
    try {
      const library = this.snapshot();
      // Битым хранилище обычно оказывается при первом же чтении — здесь,
      // а не в enabled(): пустое уехало бы на ПК как «всё удалено»
      if (this._unreadable()) return false;
      const before = JSON.stringify(library);
      let res;
      try {
        res = await fetch(`${BASE}/api/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            peer: this.peer(),
            device: `Foundry: ${game.world?.title ?? ''}`.trim(),
            applied: Number(localStorage.getItem(APPLIED_KEY) || 0),
            library
          }),
          signal: AbortSignal.timeout(TIMEOUT)
        });
      } catch {
        // Приложение не запущено — это обычное дело, не ошибка
        this.online = false;
        return false;
      }
      if (!res.ok) {
        this.online = false;
        console.warn(`Lazy Music | сводка с ПК: ответ ${res.status}`);
        return false;
      }
      const data = await res.json().catch(() => null);
      if (data?.app !== 'lazy-music' || Number(data.version) > WIRE || !data.library) return false;
      this.online = true;
      // Правки «Мастерской» с библиотекой не связаны: приходят как есть
      LMEdits.set(data.edits);

      // Пока ждали ответа, здесь что-то поправили. Применять нельзя — затрём
      // правку; сводим ещё раз, и она уедет с новой сводкой
      if (JSON.stringify(this.snapshot()) !== before) {
        this.soon();
        return false;
      }

      // Сведённое уносит много разом — сначала спросить. «Оставить» —
      // сводим заново как в первый раз (applied 0): центр тогда только
      // складывает, и пропавшее возвращается на ПК и телефон
      const plan = this.build(data.library);
      const current = LMSettings.getCustomPlaylists();
      const loss = this.loss(current, plan.next, plan.names);
      const key = JSON.stringify(loss);
      if (this.suspicious(loss, current, plan.next) && key !== this._allowed) {
        console.warn('Lazy Music | сводка с ПК уносит много разом — спрашиваю:', loss);
        const yes = await this._ask(loss);
        if (!yes) {
          localStorage.setItem(APPLIED_KEY, '0');
          this._allowed = null;
          this.soon();
          return false;
        }
        this._allowed = key;
        // Пока Мастер думал, здесь могли что-то поправить — сведём ещё раз,
        // повторно уже не спросим
        if (JSON.stringify(this.snapshot()) !== before) { this.soon(); return false; }
      }
      this._allowed = null;
      if (loss.lists.length || loss.tracks || loss.names) LMSettings.backup('hub');

      const change = this.apply(data.library);
      localStorage.setItem(APPLIED_KEY, String(data.rev));
      localStorage.setItem(LAST_KEY, String(Date.now()));
      if (change) {
        console.log(`Lazy Music | сводка с ПК (${reason}): +${change.added} −${change.removed}`);
        Hooks.callAll('lazyMusicLibrarySynced', change);
      }
      return true;
    } finally {
      this.busy = false;
      if (this._again) { this._again = false; this.soon(); }
    }
  },

  /**
   * Заменяет свои списки сведёнными. Идентификаторы списков с тем же именем
   * сохраняются — на них держится открытый список и кнопка удаления. Треки
   * не с YouTube, если были, остаются в конце своего списка.
   *
   * @returns {{added:number, removed:number}|null} null — ничего не поменялось
   */
  apply(lib) {
    const { current, next, names } = this.build(lib);
    const sameLists = JSON.stringify(next) === JSON.stringify(current);
    if (sameLists && sameNames(names, LMSettings.getTrackNames())) return null;

    const pairs = lists => new Set(lists.flatMap(p => p.tracks.map(t => `${norm(p.name)}\u0001${t.id}`)));
    const was = pairs(current);
    const now = pairs(next);
    const added = [...now].filter(x => !was.has(x)).length;
    const removed = [...was].filter(x => !now.has(x)).length;

    LMSettings.quietly(() => {
      LMSettings.saveCustomPlaylists(next);
      LMSettings.setTrackNames(names);
    });
    return { added, removed };
  },

  /** Свои списки в том виде, какими они станут после сводки. Ничего не пишет. */
  build(lib) {
    const current = LMSettings.getCustomPlaylists();
    const byName = new Map(current.map(p => [norm(p.name), p]));
    const taken = new Set(current.map(p => p.id));

    const next = (lib.playlists ?? []).map(p => {
      const old = byName.get(norm(p.name));
      const oldArt = new Map((old?.tracks ?? []).map(t => [t.id, t.albumArt]));
      let id = old?.id;
      if (!id) {
        id = LMSettings._freshCustomId(taken);
        taken.add(id);
      }
      return {
        id,
        name: p.name,
        tracks: [
          ...(p.tracks ?? []).map(t => ({
            id: t.id,
            title: t.title || t.id,
            artist: t.artist || '',
            albumArt: t.art || oldArt.get(t.id) || '',
            source: 'youtube'
          })),
          ...(old?.tracks ?? []).filter(t => !isYouTube(t))
        ]
      };
    });

    const names = lib.names && typeof lib.names === 'object' ? lib.names : {};
    return { current, next, names };
  }
};
