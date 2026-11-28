import { timedFetch } from './playbackPolicy.ts';
import { eventBus } from '../core/eventBus.ts';
import { logger } from '../core/logger.ts';
import { processSongRequest, describeLinkSources, describeTextSearch, type RequestHandlerConfig, type SongRequestOutcome } from './requestHandler.ts';
import type { RewardRedeemedEvent } from '../core/events.ts';
import type { RedemptionStatus } from '../integrations/twitch/channelPointsApi.ts';
import { findQueuedRedemption } from '../db/musicQueue.ts';
import { getRedemptionDecision, markRedemptionSynced, saveRedemptionDecision } from '../db/redemptionDecisions.ts';

export interface PointsRequestHandlerConfig {
  request: RequestHandlerConfig;
  /** Выполнить (FULFILLED) или отклонить с возвратом баллов (CANCELED) активацию в Twitch. */
  setRedemptionStatus: (redemption: RewardRedeemedEvent, status: RedemptionStatus) => Promise<void>;
  /**
   * Privilege-режим (MUSIC_PRIVILEGE_MODE): true — пользователь модератор
   * или VIP, и его заказ принимается бесплатно. Не задано — режим выключен.
   */
  isPrivileged?: (userId: string) => Promise<boolean>;
}

function reply(text: string): void {
  eventBus.emit('chat.reply', { text });
}

/** Подписывает обработчик заказов за баллы канала на активации награды. */
export function registerPointsRequestHandler(cfg: PointsRequestHandlerConfig, fetchImpl: typeof fetch = timedFetch): () => void {
  const processing = new Set<string>();
  const statusUpdates = new Map<string, Promise<void>>();
  const setStatus = cfg.setRedemptionStatus;
  cfg = {
    ...cfg,
    setRedemptionStatus(redemption, status) {
      const id = redemption.redemptionId;
      const active = statusUpdates.get(id);
      if (active) return active;
      const update = Promise.resolve().then(() => setStatus(redemption, status)).finally(() => statusUpdates.delete(id));
      statusUpdates.set(id, update);
      return update;
    },
  };
  const onRedeemed = (redemption: RewardRedeemedEvent): void => {
    const id = redemption.redemptionId;
    if (processing.has(id)) return;
    processing.add(id);
    void handleRedemption(redemption, cfg, fetchImpl)
      .catch((err) => logger.error('music', `Ошибка обработки активации ${id}`, err))
      .finally(() => processing.delete(id));
  };
  const onSettled = (e: { redemption: RewardRedeemedEvent; confirmed: boolean }): void => {
    void settleRedemption(cfg, e.redemption, e.confirmed ? 'FULFILLED' : 'CANCELED').catch((err) => {
      logger.error('music', `Не удалось обновить статус активации ${e.redemption.redemptionId}`, err);
    });
  };
  eventBus.on('song.request_settled', onSettled);
  eventBus.on('channel_points.redeemed', onRedeemed);
  return () => {
    eventBus.off('channel_points.redeemed', onRedeemed);
    eventBus.off('song.request_settled', onSettled);
  };
}

async function settleRedemption(cfg: PointsRequestHandlerConfig, redemption: RewardRedeemedEvent, status: RedemptionStatus): Promise<void> {
  const id = redemption.redemptionId;
  saveRedemptionDecision(id, status);
  const decision = getRedemptionDecision(id)!;
  if (decision.synced) return;
  await cfg.setRedemptionStatus(redemption, decision.status);
  markRedemptionSynced(id);
  logger.info('music', `Активация ${id}: Twitch подтвердил статус ${decision.status}`);
}

/**
 * Одна активация награды "заказ музыки": те же правила, что и у команды
 * заказа (см. processSongRequest), кроме проверки фолловинга — за баллы
 * может заказывать любой зритель. Spotify подтверждается при постановке
 * в очередь, остальные источники — после проверки воспроизведения; при отказе
 * активация отклоняется, и Twitch сам возвращает зрителю баллы.
 *
 * В Privilege-режиме заказ стримера, модератора или VIP, вставший в очередь,
 * тоже отклоняется — трек остаётся в очереди, а баллы возвращаются.
 */
export async function handleRedemption(
  redemption: RewardRedeemedEvent,
  cfg: PointsRequestHandlerConfig,
  fetchImpl: typeof fetch = timedFetch,
): Promise<void> {
  const id = redemption.redemptionId;
  const decision = getRedemptionDecision(id);
  if (decision) {
    await settleRedemption(cfg, redemption, decision.status);
    return;
  }
  const queued = findQueuedRedemption(id);
  if (queued) {
    if (queued.redemption?.free) await settleRedemption(cfg, redemption, 'CANCELED');
    else if (queued.provider === 'spotify') await settleRedemption(cfg, redemption, 'FULFILLED');
    else if (queued.status === 'done') await settleRedemption(cfg, redemption, 'CANCELED');
    return;
  }

  logger.info('music', `Получена активация ${id} (${redemption.userLogin})`);
  const requester = {
    userId: redemption.userId,
    login: redemption.userLogin,
    displayName: redemption.userName,
    isBroadcaster: redemption.userId === cfg.request.twitchBroadcasterId,
  };

  const free = await isFreeRequest(redemption, requester.isBroadcaster, cfg);
  const pointsRequester = { ...requester, redemption: free ? { ...redemption, free: true } : redemption };
  let outcome: SongRequestOutcome;
  try {
    outcome = await processSongRequest(
      pointsRequester,
      redemption.userInput,
      cfg.request,
      {
        emptyArgHint: `укажи ссылку на ${describeLinkSources(cfg.request, 'или')} в тексте награды "${redemption.rewardTitle}"${describeTextSearch(cfg.request)}`,
        requireFollower: false,
      },
      fetchImpl,
    );
  } catch (err) {
    logger.error('music', 'Ошибка обработки заказа музыки за баллы канала', err);
    outcome = {
      queued: false,
      replyText: `@${redemption.userName} не получилось обработать заказ, попробуй ещё раз чуть позже`,
    };
  }

  logger.info('music', `Активация ${id}: ${outcome.queued ? 'заказ добавлен в очередь' : 'заказ отклонён'} (${outcome.replyText})`);

  if (outcome.queued && !free && outcome.provider !== 'spotify') {
    reply(outcome.replyText);
    return;
  }

  const status: RedemptionStatus = outcome.queued && !free ? 'FULFILLED' : 'CANCELED';
  let statusUpdated = true;
  try {
    await settleRedemption(cfg, redemption, status);
  } catch (err) {
    statusUpdated = false;
    logger.error(
      'music',
      `Не удалось отметить активацию награды ${redemption.redemptionId} (${redemption.userName}) как ${status} — ` +
        'повторю при сверке очереди наград Twitch',
      err,
    );
  }

  if ((outcome.queued && !free) || statusUpdated) {
    reply(outcome.replyText);
  } else {
    reply(`${outcome.replyText} (Twitch пока не подтвердил возврат баллов. Бот попробует ещё раз)`);
  }
}

/**
 * Privilege-режим: заказ бесплатный для стримера, модераторов и VIP. Если
 * роль узнать не удалось — заказ платный, как у обычного зрителя.
 */
async function isFreeRequest(
  redemption: RewardRedeemedEvent,
  isBroadcaster: boolean,
  cfg: PointsRequestHandlerConfig,
): Promise<boolean> {
  if (!cfg.isPrivileged) return false;
  if (isBroadcaster) return true;
  try {
    return await cfg.isPrivileged(redemption.userId);
  } catch (err) {
    logger.error(
      'music',
      `Не удалось проверить, модератор или VIP ли ${redemption.userName}, — заказ будет платным`,
      err,
    );
    return false;
  }
}
