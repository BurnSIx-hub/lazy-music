/**
 * Lazy Music — Socket
 */

import { LMLog } from './log.mjs';

const SOCKET = 'module.lazy-music';

/** Что Мастер разослал — в журнал; громкость не пишем: ползунок шлёт её на каждый сдвиг. */
function logSend(action, payload, targetId) {
  if (!game.user?.isGM || action === 'log' || action === 'gmvol' || action === 'state-request' || action === 'gone') return;
  const track = action === 'state' ? payload?.playback?.track : payload;
  LMLog.add('send', {
    a: action,
    to: targetId ? (game.users.get(targetId)?.name ?? targetId) : 'всем',
    id: track?.videoId ?? track?.id,
    mode: track ? (track.streamUrl ? 'stream' : 'yt') : undefined,
    pos: typeof (track?.position ?? payload?.pos) === 'number' ? Math.round(track?.position ?? payload?.pos) : undefined,
    playing: action === 'state' ? !!payload?.playback?.playing : undefined,
  });
}

export class LMSocket {
  static _onStateRequest = null;
  static _isLeading = null;
  /** Чью музыку здесь слышно: id Мастера, приславшего последнее «играй». */
  static leader = null;

  /**
   * @param onStateRequest — кто-то подключился посреди трека и спрашивает,
   *   что играет (отвечает Мастер, у которого играет)
   * @param isLeading — этот Мастер сам ведёт музыку
   */
  static init({ onStateRequest = null, isLeading = null } = {}) {
    this._onStateRequest = onStateRequest;
    this._isLeading = isLeading;

    game.socket.on(SOCKET, (data, userId) => {
      if (!data || typeof data !== 'object') return;
      // Отправителя называет сервер Foundry вторым аргументом (v13+ — всегда);
      // поле senderId пишет сам отправитель — игрок мог бы вписать туда id
      // Мастера, поэтому без настоящего отправителя сообщение не принимаем
      if (typeof userId !== 'string') return;
      const senderId = userId;
      data = { ...data, senderId };
      const sender = game.users.get(senderId);
      if (!sender || sender.id === game.user.id) return;

      // Спросить, что играет, может любой; отвечает только Мастер
      if (data.action === 'state-request') {
        if (game.user.isGM) {
          LMLog.add('asks', {}, sender);
          this._onStateRequest?.(data.senderId);
        }
        return;
      }

      // Отчёт клиента о своей музыке — в журнал Мастера (log.mjs)
      if (data.action === 'log') {
        if (game.user.isGM) LMLog.receive(sender, data.payload);
        return;
      }

      // Команды — только от Мастера. Мастер, который сам ведёт музыку,
      // чужих не слушает; второй Мастер (и «Помощник Мастера») слушает их,
      // как игрок, — иначе он сидит без музыки
      if (!sender.isGM) return;
      if (game.user.isGM && this._isLeading?.()) return;
      if (data.targetId && data.targetId !== game.user.id) return;

      if (data.action === 'play' || (data.action === 'state' && data.payload?.playback?.track)) this.leader = senderId;
      const theirs = this.leader === senderId;

      import('./player-receiver.mjs').then(({ PlayerReceiver }) => {
        const { action, payload = {} } = data;
        switch (action) {
          case 'play':   PlayerReceiver.play(payload);             break;
          case 'pause':  PlayerReceiver.pause();                   break;
          case 'stop':   PlayerReceiver.stop();                    break;
          case 'gmvol':  PlayerReceiver.setGMVolume(payload.vol);   break;
          case 'gain':   PlayerReceiver.setTrackGain(payload.id, payload.gain); break;
          case 'seek':   PlayerReceiver.seek(payload.pos);         break;
          case 'state':  PlayerReceiver.restoreState(payload);      break;
          // Мастер перезагрузил страницу: трек доиграет сам, а петля — нет
          case 'gone':   if (theirs && PlayerReceiver.looping()) PlayerReceiver.stop(); break;
        }
      });
    });

    // Связь рвалась — команды за это время не дошли, переспрашиваем
    game.socket.on('connect', () => setTimeout(() => {
      if (!this._isLeading?.()) this.requestState();
    }, 1000));
  }

  static emit(action, payload = {}, { targetId = null } = {}) {
    logSend(action, payload, targetId);
    game.socket.emit(SOCKET, {
      action,
      payload,
      senderId: game.user.id,
      targetId
    });
  }

  static requestState() {
    this.emit('state-request');
  }
}
