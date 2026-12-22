/**
 * Lazy Music — Entry Point v2.1.2
 */

import { LMApp }         from './app.mjs';
import { LMSocket }       from './socket.mjs';
import { LMSettings }     from './settings.mjs';
import { PlayerReceiver } from './player-receiver.mjs';
import { LMMini }         from './mini-player.mjs';
import { LMCache }        from './cache.mjs';
import { LMOffline }      from './offline.mjs';
import { LMHub }          from './hub.mjs';
import { LMLog }          from './log.mjs';
import { LMLoudness }     from './loudness.mjs';
import { LMDpiCheckMenu } from './dpi-check.mjs';

Hooks.once('init', () => {
  console.log('Lazy Music | init');
  // Foundry не предоставляет хелпер `eq` — регистрируем свой, если его нет.
  // Без него шаблон падает с "Missing helper: eq" и окно не рендерится.
  if (!Handlebars.helpers.eq) {
    Handlebars.registerHelper('eq', (a, b) => a === b);
  }
  LMSettings.register();
  // «Проверить обход» — кнопка в настройках модуля, только Мастеру (dpi-check.mjs)
  game.settings.registerMenu('lazy-music', 'dpiCheck', {
    name: 'LAZYMUSIC.Settings.DpiCheck',
    label: 'LAZYMUSIC.Settings.DpiCheckLabel',
    hint: 'LAZYMUSIC.Settings.DpiCheckHint',
    icon: 'fa-solid fa-stethoscope',
    type: LMDpiCheckMenu,
    restricted: true,
  });
  LMLoudness.register();
  // Копии своих списков перед заменой (settings.mjs) — из консоли:
  // game.modules.get('lazy-music').api.backups() / .restoreBackup(0)
  const mod = game.modules.get('lazy-music');
  if (mod) mod.api = {
    backups: () => LMSettings.backups().map((b, i) => ({ i, when: new Date(b.t).toLocaleString(), reason: b.reason, lists: b.playlists?.length ?? 0 })),
    restoreBackup: (i = 0) => {
      const r = LMSettings.restoreBackup(i);
      if (r) LMApp._instance?._afterLibraryChange();
      return r;
    },
  };
});

Hooks.once('ready', () => {
  console.log('Lazy Music | ready');
  LMSocket.init({
    onStateRequest: (userId) => LMApp._instance?.syncStateToPlayer(userId),
    isLeading: () => !!LMApp._instance?.track
  });

  // Музыку вёл этот Мастер, но страница загрузилась заново: петля у игроков
  // крутилась бы без него часами
  if (game.user.isGM) LMSocket.emit('gone');
  Hooks.on('userConnected', (user, connected) => {
    const ours = () => LMSocket.leader === user.id && PlayerReceiver.looping();
    if (connected || !ours()) return;
    // Минута — на случай, если это просто моргнула связь
    setTimeout(() => { if (ours() && !game.users.get(user.id)?.active) PlayerReceiver.stop(); }, 60_000);
  });

  // Журнал у Мастера (log.mjs): кто с каким браузером пришёл, кто ушёл,
  // раз в минуту — что играет у каждого
  LMLog.report('hello', { v: game.modules.get('lazy-music')?.version, br: PlayerReceiver.browser() });
  LMLog.startBeat(() => (game.user.isGM && LMApp._instance?.track)
    ? LMApp._instance.logState()
    : PlayerReceiver.status());
  if (game.user.isGM) {
    Hooks.on('userConnected', (user, connected) => LMLog.add(connected ? 'join' : 'leave', {}, user));
  }

  // Одноразовая миграция: убираем API-ключ из world-настроек.
  LMSettings.migrateWorldSecrets().catch(e => console.warn('Lazy Music | migrate:', e));

  // Кнопка в панели плейлистов (только GM)
  if (game.user.isGM) {
    Hooks.on('renderPlaylistDirectory', _injectButton);
    const el = ui.playlists?.element;
    if (el) _injectButton(ui.playlists, el);

    // Сводка своих списков с приложением Lazy Music на этом компьютере.
    // Не запущено — молча пропускается
    Hooks.on('lazyMusicLibrarySynced', change => LMApp._instance?._afterLibrarySync(change));
    Hooks.on('lazyMusicEdits', () => LMApp._instance?.render(false));
    Hooks.on('lazyMusicSync', on => LMApp._instance?._syncChanged(on));
    LMHub.start();

    // Плейлисты, отмеченные «скачать», — докачать
    setTimeout(async () => {
      await LMCache.refresh();
      LMOffline.kick();
    }, 15000);
  }

  // Мини-плеер (у всех) не имеет своего личного регулятора громкости:
  // индивидуальная громкость берётся из штатного Foundry-ползунка «Музыка».
  LMMini.init();

  // Применяем текущую громкость сразу
  _syncVol();

  // Следим за громкостью — несколько методов параллельно для надёжности
  _setupVolumeSync();

  // Подключившийся посреди трека спрашивает у Мастера, что играет, где и
  // на какой громкости. Спрашивает и второй Мастер — он слушает, как игрок
  setTimeout(() => LMSocket.requestState(), 1000);
  setTimeout(() => LMSocket.requestState(), 5000);
});

// ── Читаем globalPlaylistVolume из Foundry ───────────────────────────────────
function _normalizeVol(vol) {
  const n = Number.parseFloat(vol);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
}

function _getFoundryVol() {
  try { return _normalizeVol(game.settings.get('core', 'globalPlaylistVolume') ?? 1); } catch { return 1; }
}

function _applyFoundryVol(vol) {
  const v = _normalizeVol(vol);
  PlayerReceiver.setFoundryVolume(v);
  if (game.user.isGM) LMApp._instance?.applyFoundryVolume(v);
}

function _syncVol() {
  _applyFoundryVol(_getFoundryVol());
}

// ── Синхронизация громкости — несколько независимых методов ─────────────────
function _setupVolumeSync() {

  // Метод 0: v13+ сам сообщает о смене громкости музыки (AudioHelper).
  // updateSetting ниже — для клиентских настроек он в v14 не зовётся
  Hooks.on('globalPlaylistVolumeChanged', v => _applyFoundryVol(v));

  // Метод 1: хук Foundry updateSetting
  // В v14 key может быть в разных форматах — проверяем оба
  Hooks.on('updateSetting', (doc) => {
    const raw = doc?.key ?? doc?.id ?? doc ?? '';
    const key = typeof raw === 'string' ? raw : '';
    if (key.endsWith('globalPlaylistVolume')) {
      setTimeout(_syncVol, 10);
    }
  });

  // Метод 2: DOM observer на штатный Foundry-ползунок «Музыка».
  // Во время перетаскивания Foundry не во всех версиях сразу пишет setting,
  // поэтому применяем input-событие напрямую к нашему плееру.
  const tryAttachSlider = () => {
    const sliders = document.querySelectorAll('input[type="range"]');
    let found = false;

    sliders.forEach(slider => {
      if (slider._lmWatched) return;
      if (!_isFoundryMusicVolumeSlider(slider)) return;

      slider._lmWatched = true;
      found = true;
      console.log('Lazy Music | Found Foundry music volume slider');

      // Положение ползунка — не громкость: Foundry пишет в настройку
      // inputToVolume (в степени 1.5), иначе после отпускания проседало
      const toVol = foundry.audio?.AudioHelper?.inputToVolume ?? (v => v);
      const apply = () => _applyFoundryVol(toVol(slider.value));
      slider.addEventListener('input', apply);
      slider.addEventListener('change', apply);
    });

    return found;
  };

  Hooks.on('renderPlaylistDirectory', () => setTimeout(tryAttachSlider, 0));
  Hooks.on('renderSidebarTab', () => setTimeout(tryAttachSlider, 0));

  // Пробуем сразу
  if (!tryAttachSlider()) {
    // Панель не отрисована — ждём через MutationObserver
    const obs = new MutationObserver(() => {
      if (tryAttachSlider()) {
        obs.disconnect();
        console.log('Lazy Music | Volume slider attached via MutationObserver');
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => obs.disconnect(), 30000);
  }

  // Метод 3: polling каждые 500мс — грубо, но работает как последний резерв
  // Только пока слайдер не найден через DOM
  let _pollCount = 0;
  const poll = setInterval(() => {
    _pollCount++;
    _syncVol(); // синхронизируем из game.settings
    if (tryAttachSlider() || _pollCount > 20) clearInterval(poll);
  }, 500);
}

function _isFoundryMusicVolumeSlider(slider) {
  if (slider.closest('#lazy-music-app, .lazy-music-app, #lm-mini')) return false;

  // Штатные ползунки названы по настройке (у v13+ имя на обёртке
  // <range-picker>). Если имя есть — решает только оно: поиск по тексту
  // вокруг цеплял и «Окружение» с «Интерфейсом» — над ними общий блок
  // со словом «Музыка» (баг 2026-11-04)
  // Ползунки звуков в плейлистах (без имени) — тоже не наши
  const picker = slider.closest('range-picker');
  const named = (picker ?? slider).getAttribute('name') ?? '';
  if (picker || /^global\w*Volume$/.test(named)) return named === 'globalPlaylistVolume';

  const text = _sliderContext(slider).toLowerCase();
  if (text.includes('globalplaylistvolume') || text.includes('global-playlist-volume')) return true;

  const inPlaylists = slider.closest('#playlists, .playlists-sidebar, [data-tab="playlists"], aside.playlists');
  if (!inPlaylists) return false;

  return text.includes('музык') || text.includes('music') ||
         text.includes('плейлист') || text.includes('playlist');
}

function _sliderContext(slider) {
  const parts = [
    slider.name,
    slider.id,
    slider.getAttribute('aria-label'),
    slider.getAttribute('title'),
    slider.getAttribute('data-tooltip'),
    slider.dataset?.setting,
    slider.dataset?.settingId,
  ];

  let node = slider;
  for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
    parts.push(
      node.textContent,
      node.className,
      node.id,
      node.getAttribute?.('aria-label'),
      node.getAttribute?.('title'),
      node.getAttribute?.('data-tooltip'),
      node.dataset?.setting,
      node.dataset?.settingId,
    );
  }

  return parts.filter(Boolean).join(' ');
}

// ── Кнопка LAZY MUSIC в панели ───────────────────────────────────────────────
function _injectButton(app, html) {
  const root = html instanceof HTMLElement ? html : html[0];
  if (!root || root.querySelector('#lm-panel-btn')) return;

  const btn = document.createElement('button');
  btn.id = 'lm-panel-btn';
  btn.className = 'lm-panel-btn';
  btn.innerHTML = `<i class="fas fa-compact-disc"></i> Lazy Music`;
  btn.addEventListener('click', () => LMApp.open());

  const header = root.querySelector('.directory-header, header');
  if (!header) return;

  const wrap = document.createElement('div');
  wrap.className = 'lm-panel-btn-wrap';
  wrap.appendChild(btn);
  header.after(wrap);
}

// ─── BurnHub tile (необязательная интеграция: без хаба вызов уходит в никуда) ───
Hooks.once("ready", () => {
  Hooks.callAll("hubRegisterTile", {
    moduleId: "lazy-music",
    title: "Lazy Music",
    icon: "fa-solid fa-music",
    order: 10,
    gmOnly: true,
    onClick: () => LMApp.open()
  });
});
