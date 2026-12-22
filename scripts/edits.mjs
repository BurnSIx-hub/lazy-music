/**
 * Lazy Music — треки с правками из «Мастерской» приложения на ПК.
 *
 * Приложение обрезает трек, зацикливает кусок, меняет скорость и громкость
 * частей и собирает готовый MP3. Какие правки есть, оно говорит в ответе на
 * сводку (hub.mjs), файлы забирает помощник (/api/edits в helper.mjs) и
 * кладёт в общий кэш: «Название [id].edit-<ключ>.mp3». Трек с правкой играет
 * оттуда — у Мастера и у игроков. Нет файла или помощника — играет обычный.
 *
 * Петля. <audio> повторяет файл с паузой, а у MP3 ещё и тишина по краям,
 * поэтому каждый клиент разворачивает петлю сам: разбирает MP3 в отсчёты и
 * склеивает из них длинный WAV — вступление и круг, круг, круг… Кругов
 * часа на два, но в памяти круг лежит один: Blob ссылается на него много раз.
 */

import { LMCache } from './cache.mjs';

const HELPER = 'http://127.0.0.1:8766';
const KEY = 'lazy-music-edits';
const RATE = 44100;
/**
 * MP3 сдвигает звук на тысячу-другую отсчётов, и у каждого браузера своя
 * поправка. Круг вырезаем с этим отступом: приложение дописало после него
 * ещё 6000 отсчётов, а повторяется звук с любого места одинаково.
 */
const SHIFT = 2400;
const TAPE = 2 * 3600 * RATE;
/** Дольше — не разворачиваем: разобранный звук занял бы сотни мегабайт. */
const LONGEST = 12 * 60;

const valid = e => e && /^[a-z0-9]{4,24}$/.test(e.key) && ['lead', 'intro', 'body'].every(k => Number.isSafeInteger(e[k]) && e[k] >= 0);

export const LMEdits = {
  _items: null,
  _asked: '',

  /** Правки: id → { key, lead, intro, body } (в отсчётах; body 0 — без петли). */
  get items() {
    if (!this._items) {
      try { this._items = JSON.parse(localStorage.getItem(KEY) || '{}') ?? {}; } catch { this._items = {}; }
    }
    return this._items;
  },

  /** Говорило ли приложение о правках этому браузеру — и прочиталось ли сказанное. */
  _known() {
    try { return !!JSON.parse(localStorage.getItem(KEY)); } catch { return false; }
  },

  /** Ответ сводки. Приложение старое и о правках не знает — не трогаем. */
  set(items) {
    if (!items || typeof items !== 'object') return;
    this._items = Object.fromEntries(Object.entries(items).filter(([, e]) => valid(e)));
    localStorage.setItem(KEY, JSON.stringify(this._items));
    return this.fetch();
  },

  /**
   * Попросить помощника: новое — скачать, ненужное — стереть. Помощника нет
   * или он старый — спросим при следующей сводке.
   */
  async fetch() {
    // Пустой список стёр бы файлы: «не знаю» — не то же, что «правок нет»
    if (!this._known()) return;
    const want = Object.fromEntries(Object.entries(this.items).map(([id, e]) => [id, e.key]));
    const key = JSON.stringify(want);
    if (key === this._asked && Object.entries(want).every(([id, k]) => LMCache.edit(id, k))) return;
    try {
      const res = await fetch(`${HELPER}/api/edits`, { method: 'POST', body: key, signal: AbortSignal.timeout(120_000) });
      if (!res.ok) return;
      const { urls } = await res.json();
      LMCache.setEdits(urls ?? {});
      this._asked = key;
      Hooks.callAll('lazyMusicEdits');
    } catch { /* помощник не запущен */ }
  },

  /** Трек с правкой, готовый играть: { url, key, loop } — или null. */
  ready(id) {
    const e = this.items[id];
    const url = e && LMCache.edit(id, e.key);
    if (!url) return null;
    return { url, key: e.key, loop: e.body ? { lead: e.lead, intro: e.intro, body: e.body } : null };
  },
};

// ── Петля ───────────────────────────────────────────────────────────────────

/** Место, как его видит человек: сколько бы кругов ни прошло — вступление и круг. */
export function loopAt(sec, loop) {
  if (!loop) return sec;
  const lead = loop.lead / RATE, body = loop.body / RATE;
  return sec >= lead + body ? lead + ((sec - lead) % body) : sec;
}

/** Длина на экране, секунды. */
export const loopLength = loop => (loop.lead + loop.body) / RATE;

function wavHeader(frames) {
  const v = new DataView(new ArrayBuffer(44));
  const text = (at, s) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  const size = frames * 4;
  text(0, 'RIFF'); v.setUint32(4, 36 + size, true); text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, RATE, true); v.setUint32(28, RATE * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  text(36, 'data'); v.setUint32(40, size, true);
  return v.buffer;
}

/** Отсчёты по 16 бит, каналы вперемежку: от `from`, штук `n`. */
function pcm(audio, from, n) {
  const l = audio.getChannelData(0), r = audio.getChannelData(audio.numberOfChannels > 1 ? 1 : 0);
  const out = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    out[i * 2] = Math.max(-32768, Math.min(32767, Math.round((l[from + i] ?? 0) * 32767)));
    out[i * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round((r[from + i] ?? 0) * 32767)));
  }
  return out;
}

/** Развёрнутая петля из разобранного MP3 — Blob с WAV. */
export function tapeOf(audio, { intro, body }) {
  const first = intro + SHIFT;
  if (audio.length < first + body) throw new Error('петля обрезана');
  const circle = new Blob([pcm(audio, first, body)]);
  const times = Math.max(2, Math.ceil(TAPE / body));
  return new Blob([wavHeader(first + body * times), pcm(audio, 0, first), ...Array(times).fill(circle)], { type: 'audio/wav' });
}

/** Последние развёрнутые: пауза и «играй» снова не разбирают MP3 заново. */
const tapes = new Map();

/** Адрес развёрнутой петли. */
export function loopTape(url, loop) {
  if (loopLength(loop) > LONGEST) return Promise.reject(new Error('петля длинная'));
  const key = `${url}|${loop.intro}|${loop.body}`;
  if (!tapes.has(key)) {
    // Два последних: прежний трек ещё доигрывает, пока разбирается новый
    for (const [k, p] of [...tapes].slice(0, -1)) {
      tapes.delete(k);
      p.then(u => URL.revokeObjectURL(u), () => {});
    }
    const made = (async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const audio = await new OfflineAudioContext(2, 1, RATE).decodeAudioData(await res.arrayBuffer());
      return URL.createObjectURL(tapeOf(audio, loop));
    })();
    made.catch(() => tapes.delete(key));
    tapes.set(key, made);
  }
  return tapes.get(key);
}
