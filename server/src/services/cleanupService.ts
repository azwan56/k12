import type { DbClient } from '../db/database.js';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * ONE_DAY_MS;

export interface CleanupSummary {
  qrSessions: number;
  guardianInvites: number;
  resetCodes: number;
}

/**
 * Remove expired transient auth/invite rows to keep SQLite/PostgreSQL tables compact.
 * Retains password reset codes for 7 days so daily SMS quotas (24h) remain intact.
 */
export async function cleanupExpiredRecords(
  db: DbClient,
  now: number = Date.now()
): Promise<CleanupSummary> {
  const qrCutoff = now - ONE_DAY_MS;
  const inviteCutoff = now - ONE_DAY_MS;
  const resetCutoff = now - SEVEN_DAYS_MS;

  const qr = await db.execute(
    `DELETE FROM wechat_qr_sessions WHERE expires_at < $1`,
    [qrCutoff]
  );
  const invites = await db.execute(
    `DELETE FROM guardian_invites WHERE expires_at < $1`,
    [inviteCutoff]
  );
  const resetCodes = await db.execute(
    `DELETE FROM password_reset_codes
     WHERE (consumed_at IS NOT NULL AND consumed_at < $1)
        OR expires_at < $2`,
    [resetCutoff, resetCutoff]
  );

  return {
    qrSessions: qr.rowCount,
    guardianInvites: invites.rowCount,
    resetCodes: resetCodes.rowCount,
  };
}
