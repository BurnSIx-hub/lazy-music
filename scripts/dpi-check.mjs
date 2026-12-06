/**
 * Lazy Music — «Проверить обход» в настройках модуля (с 2.18.1).
 *
 * Помощник проверяет по шагам, что мешает качать с YouTube: идёт ли он
 * через VPN, отвечает ли youtube.com напрямую и каждым способом нарезки,
 * с какой скоростью идёт звук с googlevideo (server/dpi.mjs, check).
 * Отчёт — простым текстом: его копируют и пересылают тому, кто разбирается.
 * Копия отчёта лежит в %LOCALAPPDATA%\lazy-music\dpi-check.txt.
 */

import { LMApp } from './app.mjs';

const L  = k => game.i18n.localize(`LAZYMUSIC.${k}`);
const LF = (k, d) => game.i18n.format(`LAZYMUSIC.${k}`, d);
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

let running = false;

export async function runDpiCheck() {
  if (running) return ui.notifications.info(L('DpiCheckRunning'));
  running = true;
  ui.notifications.info(L('DpiCheckRunning'));
  let res, data;
  try {
    // Проверка идёт до нескольких минут: дюжина путей, по 6 секунд на ответ
    // youtube.com и по 10 на скачивание звука
    res = await fetch(`${LMApp.HELPER_URL}/api/dpi/check`, { method: 'POST', signal: AbortSignal.timeout(420_000) });
    data = await res.json().catch(() => ({}));
  } catch {
    ui.notifications.error(L('HelperDownCheck'));
    return;
  } finally {
    running = false;
  }
  if (!data.report) {
    // Помощник до 2.18.1 о проверке не знает
    ui.notifications.error(res.status === 404 || !data.error ? L('DpiCheckOldHelper') : LF('DpiCheckFailed', { error: data.error }));
    return;
  }
  await foundry.applications.api.DialogV2.wait({
    window: { title: L('DpiCheckTitle') },
    position: { width: 760 },
    content: `<p>${L('DpiCheckIntro')}</p>
      <textarea readonly style="width:100%;height:360px;font-family:monospace;font-size:12px;white-space:pre">${esc(data.report)}</textarea>`,
    buttons: [
      { action: 'copy', label: L('DpiCheckCopy'), icon: 'fa-solid fa-copy', default: true,
        callback: async () => { await game.clipboard.copyPlainText(data.report); ui.notifications.info(L('DpiCheckCopied')); } },
      { action: 'close', label: L('DpiCheckClose') },
    ],
    rejectClose: false,
  }).catch(() => null);
}

/** Кнопка в настройках: Foundry создаёт окно и зовёт render — вместо окна запускаем проверку. */
export class LMDpiCheckMenu extends foundry.applications.api.ApplicationV2 {
  render() {
    runDpiCheck();
    return this;
  }
}
