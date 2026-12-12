import type { DBClient } from '@/db/client';
import type { TrustStatus, WhitelistSource } from '@/config';
import { WHITELIST_CONFIG } from '@/config';

/**
 * User trust information from database
 */
export interface UserTrust {
  user_id: string;
  username: string | null;
  trust_status: TrustStatus;
  consecutive_clean_count: number;
  total_spam_count: number;
  whitelisted_at: number | null;
  whitelisted_by: WhitelistSource | null;
  last_message_at: number | null;
  first_private_message_id: number | null;
  first_round_message_ids: string | null;
  created_at: number;
}

/**
 * Get user trust information from database
 */
export async function getUserTrust(
  db: DBClient,
  userId: string
): Promise<UserTrust | null> {
  const result = await db
    .prepare('SELECT * FROM user_trust WHERE user_id = ?')
    .bind(userId)
    .first<UserTrust>();

  return result || null;
}

/** 新用户的首次私聊 ID 在整轮处理完成后写入。 */
export async function getOrCreateUserTrust(
  db: DBClient, userId: string, username?: string
): Promise<UserTrust> {
  const existing = await getUserTrust(db, userId);
  if (existing) return existing;

  const now = Date.now();
  const inserted = await db.prepare(`
    INSERT INTO user_trust (user_id, username, trust_status, created_at, last_message_at, first_private_message_id)
    VALUES (?, ?, 'new', ?, ?, NULL)
    ON CONFLICT(user_id) DO NOTHING RETURNING *
  `).bind(userId, username || null, now, now).first<UserTrust>();
  const user = inserted ?? await getUserTrust(db, userId);
  if (!user) throw new Error('Failed to load trust information for message');
  return user;
}

/**
 * Update user's trust status
 */
export async function updateTrustStatus(
  db: DBClient,
  userId: string,
  status: TrustStatus,
  whitelistedBy?: WhitelistSource
): Promise<void> {
  const now = Date.now();

  if (status === 'trusted' && whitelistedBy) {
    // When promoting to trusted, record whitelist information
    await db
      .prepare(
        `UPDATE user_trust
         SET trust_status = ?,
             whitelisted_at = ?,
             whitelisted_by = ?
         WHERE user_id = ?`
      )
      .bind(status, now, whitelistedBy, userId)
      .run();
  } else {
    // For other status changes
    await db
      .prepare('UPDATE user_trust SET trust_status = ? WHERE user_id = ?')
      .bind(status, userId)
      .run();
  }
}

/**
 * Increment consecutive clean count after a message passes AI check
 */
export async function incrementCleanCount(
  db: DBClient,
  userId: string
): Promise<void> {
  const now = Date.now();
  await db
    .prepare(
      `UPDATE user_trust
       SET consecutive_clean_count = consecutive_clean_count + 1,
           last_message_at = ?
       WHERE user_id = ?`
    )
    .bind(now, userId)
    .run();
}

/**
 * Record a spam message (reset consecutive count, increment total spam count)
 */
export async function recordSpam(db: DBClient, userId: string): Promise<void> {
  const now = Date.now();
  await db
    .prepare(
      `UPDATE user_trust
       SET consecutive_clean_count = 0,
           total_spam_count = total_spam_count + 1,
           trust_status = 'monitoring',
           last_message_at = ?
       WHERE user_id = ?`
    )
    .bind(now, userId)
    .run();
}

/**
 * Check if user qualifies for automatic whitelisting and promote if so
 * Returns true if user was promoted to whitelist
 */
export async function checkAndPromoteToWhitelist(
  db: DBClient,
  userId: string
): Promise<boolean> {
  const user = await getUserTrust(db, userId);

  if (!user) {
    return false;
  }

  // Check if user meets whitelist criteria
  const meetsRequirements =
    user.consecutive_clean_count >= WHITELIST_CONFIG.REQUIRED_CLEAN_COUNT &&
    user.total_spam_count <= WHITELIST_CONFIG.MAX_ALLOWED_SPAM_COUNT;

  if (meetsRequirements && user.trust_status !== 'trusted') {
    // Promote user to whitelist
    await updateTrustStatus(db, userId, 'trusted', 'auto');
    return true;
  }

  return false;
}

/**
 * Manually whitelist a user (by admin command)
 */
export async function manuallyWhitelistUser(
  db: DBClient,
  userId: string,
  username?: string
): Promise<void> {
  const now = Date.now();

  // Use INSERT ... ON CONFLICT to handle both new and existing users
  await db
    .prepare(
      `INSERT INTO user_trust (user_id, username, trust_status, whitelisted_at, whitelisted_by, created_at, consecutive_clean_count, total_spam_count, last_message_at)
       VALUES (?, ?, 'trusted', ?, 'admin', ?, 0, 0, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         trust_status = 'trusted',
         whitelisted_at = excluded.whitelisted_at,
         whitelisted_by = 'admin',
         username = excluded.username`
    )
    .bind(userId, username || null, now, now, now)
    .run();
}

/**
 * Remove user from whitelist (demote to new user status)
 */
export async function removeFromWhitelist(
  db: DBClient,
  userId: string
): Promise<void> {
  await db
    .prepare(
      `UPDATE user_trust
       SET trust_status = 'new',
           consecutive_clean_count = 0,
           total_spam_count = total_spam_count + 1,
           whitelisted_at = NULL,
           whitelisted_by = NULL
       WHERE user_id = ?`
    )
    .bind(userId)
    .run();
}

/**
 * Update last message timestamp
 */
export async function updateLastMessageTime(
  db: DBClient,
  userId: string
): Promise<void> {
  await db
    .prepare('UPDATE user_trust SET last_message_at = ? WHERE user_id = ?')
    .bind(Date.now(), userId)
    .run();
}

export function wasInFirstRound(user: UserTrust, messageId: number): boolean {
  return user.first_round_message_ids !== null
    && (JSON.parse(user.first_round_message_ids) as number[]).includes(messageId);
}

// Save the receipt and count the verdict in the same write, including on retries.
export async function completeFirstRound(
  db: DBClient, userId: string, ids: number[], verdict: string
): Promise<boolean> {
  const spam = verdict.startsWith('SPAM');
  const clean = !spam && verdict !== 'UNCHECKED';
  const result = await db.prepare(`
    UPDATE user_trust
    SET first_private_message_id = ?, first_round_message_ids = ?, last_message_at = ?,
        consecutive_clean_count = CASE WHEN ? THEN 0 ELSE consecutive_clean_count + ? END,
        total_spam_count = total_spam_count + ?,
        trust_status = CASE WHEN ? THEN 'monitoring' ELSE trust_status END
    WHERE user_id = ? AND first_private_message_id IS NULL
    RETURNING user_id
  `).bind(ids[0], JSON.stringify(ids), Date.now(), Number(spam), Number(clean),
    Number(spam), Number(spam), userId).first();
  return result !== null;
}
