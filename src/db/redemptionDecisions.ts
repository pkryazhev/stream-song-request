import { getDb } from './index.ts';
import type { RedemptionStatus } from '../integrations/twitch/channelPointsApi.ts';

export function getRedemptionDecision(id: string): { status: RedemptionStatus; synced: number } | undefined {
  return getDb().prepare('SELECT status, synced FROM redemption_decisions WHERE redemption_id = ?')
    .get(id) as { status: RedemptionStatus; synced: number } | undefined;
}

export function saveRedemptionDecision(id: string, status: RedemptionStatus): void {
  getDb().prepare('INSERT OR IGNORE INTO redemption_decisions (redemption_id, status) VALUES (?, ?)').run(id, status);
}

export function markRedemptionSynced(id: string): void {
  getDb().prepare('UPDATE redemption_decisions SET synced = 1 WHERE redemption_id = ?').run(id);
}
