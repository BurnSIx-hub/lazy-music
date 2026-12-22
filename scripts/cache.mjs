/**
 * Lazy Music — карта локального кэша.
 *
 * Странице читать диск нельзя, но у Foundry есть собственный серверный обзор
 * файлов: FilePicker.browse возвращает то, что реально лежит в cache/.
 * Поэтому скачанный трек играется прямо из папки — помощник для этого не нужен
 * вообще, а файлы, положенные в cache/ руками, подхватываются сами.
 *
 * Ключ карты — идентификатор видео: он в конце имени файла в квадратных
 * скобках («Исполнитель — Название [id].m4a», с 2.16.0) или само имя.
 * Значение —
 * путь относительно корня Foundry, пригодный и для GM, и для игроков.
 *
 * С 2.12.0 кэш лежит в Data/lazy-music-cache, вне папки модуля: обновление
 * модуля стирает его папку целиком. Старое место ещё читается — там остаются
 * файлы, пока помощник их не перенёс (и положенные руками по старой подсказке).
 */

const CACHE_DIRS = ['lazy-music-cache', 'modules/lazy-music/cache'];
const AUDIO_EXT = ['m4a', 'webm', 'opus', 'mp3', 'ogg', 'aac', 'flac', 'wav'];

// В v13 FilePicker переехал в неймспейс приложений; глобальный алиас ещё жив.
const FP = () => foundry.applications?.apps?.FilePicker ?? globalThis.FilePicker;

/** Идентификатор из имени файла без расширения — правило как в helper.mjs. */
function idOf(stem) {
  return /^(?:.* )?\[([A-Za-z0-9_-]{11})\]$/.exec(stem)?.[1] ?? stem;
}

/** Чужой файл со знаком % в имени не должен ронять всю папку. */
function decode(raw) {
  try { return decodeURIComponent(raw); } catch { return raw; }
}

/** Трек с правками из «Мастерской» ПК: «Название [id].edit-<ключ>.mp3» (edits.mjs). */
function editOf(stem) {
  const m = /\.edit-([a-z0-9]{4,24})$/.exec(stem);
  return m ? { id: idOf(stem.slice(0, m.index)), key: m[1] } : null;
}

export const LMCache = {
  /** videoId → путь к файлу */
  _map: new Map(),
  /** `videoId~ключ` → путь к файлу с правками */
  _edits: new Map(),
  _news: new Map(),
  _seq: 0,

  /**
   * Перечитывает содержимое cache/. Один запрос к своему же серверу — дёшево,
   * поэтому зовётся при открытии окна и при каждой смене плейлиста.
   */
  async refresh() {
    const map = new Map();
    const edits = new Map();
    const since = this._seq;
    for (const dir of CACHE_DIRS) {
      try {
        const res = await FP()?.browse('data', dir);
        for (const raw of res?.files ?? []) {
          const name = decode(raw).split('/').pop();
          const dot  = name.lastIndexOf('.');
          if (dot < 1) continue;
          if (!AUDIO_EXT.includes(name.slice(dot + 1).toLowerCase())) continue;
          const edit = editOf(name.slice(0, dot));
          if (edit) { edits.set(`${edit.id}~${edit.key}`, raw); continue; }
          const id = idOf(name.slice(0, dot));
          if (!map.has(id)) map.set(id, raw); // новое место первым
        }
      } catch (e) {
        // Папки нет (ничего не качали, старое место помощник уже убрал) или
        // нет права browse — не беда: идём обычным путём через помощника.
        // Про старое место молчим: его отсутствие — норма
        if (dir === CACHE_DIRS[0]) console.log('Lazy Music | кэш не прочитан:', e?.message ?? e);
      }
    }
    // Пока папку обходили, файл скачался или переименовался — верить этому
    for (const [id, n] of this._news) if (n.seq > since) map.set(id, n.url);
    this._map = map;
    this._edits = edits;
    console.log(`Lazy Music | в кэше треков: ${map.size}`);
    return map;
  },

  /** Путь к файлу трека или null, если его нет на диске. */
  get(id) { return this._map.get(id) ?? null; },

  has(id) { return this._map.has(id); },

  /** Путь к треку с правкой или null. */
  edit(id, key) { return this._edits.get(`${id}~${key}`) ?? null; },

  /** Помощник забрал правки: `videoId~ключ` → путь. */
  setEdits(urls) { this._edits = new Map(Object.entries(urls)); },

  /** Файл с правкой не открылся. */
  forgetEdit(id, key) { this._edits.delete(`${id}~${key}`); },

  /** Помощник только что скачал трек — запоминаем без повторного обзора. */
  remember(id, url) {
    if (!id || !url) return;
    this._map.set(id, url);
    this._news.set(id, { url, seq: ++this._seq });
  },

  /** Файл не открылся — забываем, чтобы в следующий раз пойти качать. */
  forget(id) { this._map.delete(id); this._news.delete(id); },

  /** Проставляет трекам флаг `cached` для шаблона. */
  mark(tracks = []) {
    for (const t of tracks) t.cached = this._map.has(t.id);
    return tracks;
  },
};
