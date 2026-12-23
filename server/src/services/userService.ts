import crypto from 'node:crypto';
import type { DbClient, DbQueryRunner } from '../db/database.js';

export interface UserRow {
  id: string;
  internal_email: string;
  display_name: string;
  avatar_id: string;
  photo_url: string | null;
  grade: string;
  provider: string;
  profile_json: string;
  rewards_json: string;
  mathgenius_profile_json: string | null;
  notify_settings_json: string;
  created_at: number;
  updated_at: number;
}

export function buildInternalWeChatEmail(userId: string): string {
  const safe = userId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'user';
  return `u_${safe}@wechat.vanpower.net`.toLowerCase();
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function upsertWeChatUser(
  db: DbClient,
  params: {
    openid: string;
    unionid?: string | null;
    nickname?: string | null;
    headimgurl?: string | null;
  }
): Promise<UserRow> {
  const now = Date.now();
  const cleanOpenid = params.openid.trim();
  const cleanUnionid = params.unionid?.trim() || null;

  return db.transaction(async (tx: DbQueryRunner) => {
    let identity = await tx.queryOne<{ user_id: string }>(
      `SELECT user_id FROM user_identities WHERE provider = 'wechat_openid' AND identifier = $1`,
      [cleanOpenid]
    );

    if (!identity && cleanUnionid) {
      identity = await tx.queryOne<{ user_id: string }>(
        `SELECT user_id FROM user_identities WHERE provider = 'wechat_unionid' AND identifier = $1`,
        [cleanUnionid]
      );
    }

    if (identity) {
      const existing = await tx.queryOne<UserRow>(`SELECT * FROM users WHERE id = $1`, [identity.user_id]);
      if (existing) {
        const nextPhoto =
          params.headimgurl && params.headimgurl.startsWith('https://')
            ? params.headimgurl
            : existing.photo_url;
        const nextName = existing.display_name || (params.nickname ? params.nickname.trim().slice(0, 32) : '');
        await tx.execute(
          `UPDATE users SET display_name = $1, photo_url = $2, updated_at = $3 WHERE id = $4`,
          [nextName, nextPhoto, now, existing.id]
        );
        if (cleanUnionid) {
          await tx.execute(
            `INSERT INTO user_identities (id, user_id, provider, identifier, meta_json, created_at)
             VALUES ($1, $2, 'wechat_unionid', $3, $4, $5)
             ON CONFLICT (provider, identifier) DO NOTHING`,
            [`id_${crypto.randomUUID()}`, existing.id, cleanUnionid, JSON.stringify({ openid: cleanOpenid }), now]
          );
        }
        return (await tx.queryOne<UserRow>(`SELECT * FROM users WHERE id = $1`, [existing.id]))!;
      }
    }

    const userId = `wx_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const internalEmail = buildInternalWeChatEmail(userId);
    const displayName = (params.nickname || '').trim().slice(0, 32) || '微信同学';
    const photoUrl =
      params.headimgurl && params.headimgurl.startsWith('https://')
        ? params.headimgurl.slice(0, 512)
        : null;
    const avatarId = photoUrl ? 'google' : 'owl';
    const initialProfile = {
      displayName,
      avatarId,
      grade: 'G6',
      updatedAt: now,
    };

    await tx.execute(
      `INSERT INTO users (
        id, internal_email, display_name, avatar_id, photo_url, grade, provider,
        profile_json, rewards_json, mathgenius_profile_json, notify_settings_json, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, 'G6', 'wechat', $6, '{}', NULL, '{}', $7, $8)`,
      [userId, internalEmail, displayName, avatarId, photoUrl, JSON.stringify(initialProfile), now, now]
    );

    await tx.execute(
      `INSERT INTO user_identities (id, user_id, provider, identifier, meta_json, created_at)
       VALUES ($1, $2, 'wechat_openid', $3, $4, $5)`,
      [`id_${crypto.randomUUID()}`, userId, cleanOpenid, JSON.stringify({ unionid: cleanUnionid }), now]
    );

    if (cleanUnionid) {
      await tx.execute(
        `INSERT INTO user_identities (id, user_id, provider, identifier, meta_json, created_at)
         VALUES ($1, $2, 'wechat_unionid', $3, $4, $5)
         ON CONFLICT (provider, identifier) DO NOTHING`,
        [`id_${crypto.randomUUID()}`, userId, cleanUnionid, JSON.stringify({ openid: cleanOpenid }), now]
      );
    }

    return (await tx.queryOne<UserRow>(`SELECT * FROM users WHERE id = $1`, [userId]))!;
  });
}

export async function upsertDevUser(
  db: DbClient,
  params: { role: 'student' | 'parent'; suffix?: string }
): Promise<UserRow> {
  const now = Date.now();
  const cleanSuffix = (params.suffix || params.role).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || params.role;
  const userId = `dev_${cleanSuffix}`;
  const internalEmail = buildInternalWeChatEmail(userId);
  const displayName = params.role === 'parent' ? '测试家长' : '测试同学';

  const existing = await db.queryOne<UserRow>(`SELECT * FROM users WHERE id = $1`, [userId]);
  if (existing) return existing;

  const initialProfile = {
    displayName,
    avatarId: 'owl',
    grade: 'G6',
    updatedAt: now,
  };

  await db.execute(
    `INSERT INTO users (
      id, internal_email, display_name, avatar_id, photo_url, grade, provider,
      profile_json, rewards_json, mathgenius_profile_json, notify_settings_json, created_at, updated_at
    ) VALUES ($1, $2, $3, 'owl', NULL, 'G6', 'dev', $4, '{}', NULL, '{}', $5, $6)`,
    [userId, internalEmail, displayName, JSON.stringify(initialProfile), now, now]
  );

  await db.execute(
    `INSERT INTO user_identities (id, user_id, provider, identifier, meta_json, created_at)
     VALUES ($1, $2, 'dev', $3, '{}', $4)
     ON CONFLICT (provider, identifier) DO NOTHING`,
    [`id_${crypto.randomUUID()}`, userId, userId, now]
  );

  return (await db.queryOne<UserRow>(`SELECT * FROM users WHERE id = $1`, [userId]))!;
}

export async function getUserOpenId(db: DbClient, userId: string): Promise<string | null> {
  const row = await db.queryOne<{ identifier: string }>(
    `SELECT identifier FROM user_identities WHERE user_id = $1 AND provider = 'wechat_openid' LIMIT 1`,
    [userId]
  );
  return row?.identifier ?? null;
}

export function maskPhoneNumber(phone: string): string {
  const clean = phone.trim();
  if (/^1[3-9]\d{9}$/.test(clean)) {
    return `${clean.slice(0, 3)}****${clean.slice(7)}`;
  }
  return clean;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function scryptAsync(password: string, salt: string, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const expected = Buffer.from(keyHex, 'hex');
    const actual = crypto.scryptSync(password, salt, 64);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export async function verifyPasswordAsync(password: string, stored: string): Promise<boolean> {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const expected = Buffer.from(keyHex, 'hex');
    const actual = await scryptAsync(password, salt, 64);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export async function registerPhoneUser(
  db: DbClient,
  params: {
    phone: string;
    password: string;
    displayName?: string;
    grade?: 'G6' | 'G7';
  }
): Promise<UserRow> {
  const phone = params.phone.trim();
  const now = Date.now();
  const passwordHash = await hashPasswordAsync(params.password);

  return db.transaction(async (tx: DbQueryRunner) => {
    const existingIdentity = await tx.queryOne<{ user_id: string }>(
      `SELECT user_id FROM user_identities WHERE provider = 'phone_password' AND identifier = $1`,
      [phone]
    );
    if (existingIdentity) {
      throw new Error('PHONE_ALREADY_REGISTERED');
    }

    const userId = `ph_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const internalEmail = buildInternalWeChatEmail(userId);
    const masked = maskPhoneNumber(phone);
    const cleanName = (params.displayName || '').replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);
    const displayName = cleanName || `手机用户${phone.slice(-4)}`;
    const grade = params.grade === 'G7' ? 'G7' : 'G6';
    const initialProfile = {
      displayName,
      avatarId: 'owl',
      grade,
      updatedAt: now,
    };

    await tx.execute(
      `INSERT INTO users (
        id, internal_email, display_name, avatar_id, photo_url, grade, provider,
        profile_json, rewards_json, mathgenius_profile_json, notify_settings_json, created_at, updated_at
      ) VALUES ($1, $2, $3, 'owl', NULL, $4, 'phone', $5, '{}', NULL, '{}', $6, $7)`,
      [userId, internalEmail, displayName, grade, JSON.stringify(initialProfile), now, now]
    );

    await tx.execute(
      `INSERT INTO user_identities (id, user_id, provider, identifier, meta_json, created_at)
       VALUES ($1, $2, 'phone_password', $3, $4, $5)`,
      [
        `id_${crypto.randomUUID()}`,
        userId,
        phone,
        JSON.stringify({ passwordHash, phoneMasked: masked, pwdVersion: 0 }),
        now,
      ]
    );

    return (await tx.queryOne<UserRow>(`SELECT * FROM users WHERE id = $1`, [userId]))!;
  });
}

export async function authenticatePhoneUser(
  db: DbClient,
  params: { phone: string; password: string }
): Promise<UserRow | null> {
  const phone = params.phone.trim();
  const identity = await db.queryOne<{ user_id: string; meta_json: string }>(
    `SELECT user_id, meta_json FROM user_identities WHERE provider = 'phone_password' AND identifier = $1`,
    [phone]
  );
  if (!identity) return null;

  const meta = safeJsonParse<{ passwordHash?: string }>(identity.meta_json, {});
  if (!meta.passwordHash || !(await verifyPasswordAsync(params.password, meta.passwordHash))) {
    return null;
  }

  return db.queryOne<UserRow>(`SELECT * FROM users WHERE id = $1`, [identity.user_id]);
}

export async function getPhonePasswordVersion(db: DbClient, userId: string): Promise<number> {
  const identity = await db.queryOne<{ meta_json: string }>(
    `SELECT meta_json FROM user_identities WHERE user_id = $1 AND provider = 'phone_password' LIMIT 1`,
    [userId]
  );
  const meta = safeJsonParse<{ pwdVersion?: unknown }>(identity?.meta_json, {});
  return typeof meta.pwdVersion === 'number' && Number.isFinite(meta.pwdVersion)
    ? Math.floor(meta.pwdVersion)
    : 0;
}

export async function getUserMaskedPhone(db: DbClient, userId: string): Promise<string | null> {
  const identity = await db.queryOne<{ identifier: string }>(
    `SELECT identifier FROM user_identities WHERE user_id = $1 AND provider = 'phone_password' LIMIT 1`,
    [userId]
  );
  return identity?.identifier ? maskPhoneNumber(identity.identifier) : null;
}

export interface PhoneIdentityRow {
  id: string;
  user_id: string;
  identifier: string;
  meta_json: string;
}

export function hashResetCode(secret: string, phone: string, code: string): string {
  return crypto.createHash('sha256').update(`${secret}:reset:${phone}:${code}`).digest('hex');
}

export function verifyResetCodeHash(
  secret: string,
  phone: string,
  code: string,
  storedHash: string
): boolean {
  if (!storedHash) return false;
  try {
    const actual = Buffer.from(hashResetCode(secret, phone, code), 'hex');
    const expected = Buffer.from(storedHash, 'hex');
    if (actual.length === 0 || actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export async function findPhoneIdentityByPhone(
  db: DbQueryRunner,
  phone: string
): Promise<PhoneIdentityRow | null> {
  return db.queryOne<PhoneIdentityRow>(
    `SELECT id, user_id, identifier, meta_json
     FROM user_identities
     WHERE provider = 'phone_password' AND identifier = $1
     LIMIT 1`,
    [phone.trim()]
  );
}

export async function findPhoneIdentityByUserId(
  db: DbQueryRunner,
  userId: string
): Promise<PhoneIdentityRow | null> {
  return db.queryOne<PhoneIdentityRow>(
    `SELECT id, user_id, identifier, meta_json
     FROM user_identities
     WHERE user_id = $1 AND provider = 'phone_password'
     LIMIT 1`,
    [userId]
  );
}

async function applyPhonePasswordUpdateTx(
  tx: DbQueryRunner,
  params: { userId: string; newPassword: string; now: number }
): Promise<{ maskedPhone: string; pwdVersion: number } | null> {
  const identity = await findPhoneIdentityByUserId(tx, params.userId);
  if (!identity) return null;

  const masked = maskPhoneNumber(identity.identifier);
  const prevMeta = safeJsonParse<Record<string, unknown>>(identity.meta_json, {});
  const prevVersion =
    typeof prevMeta.pwdVersion === 'number' && Number.isFinite(prevMeta.pwdVersion)
      ? Math.floor(prevMeta.pwdVersion)
      : 0;
  const nextPwdVersion = prevVersion + 1;
  const passwordHash = await hashPasswordAsync(params.newPassword);
  const nextMeta = {
    ...prevMeta,
    passwordHash,
    phoneMasked: masked,
    pwdVersion: nextPwdVersion,
    passwordUpdatedAt: params.now,
  };

  await tx.execute(`UPDATE user_identities SET meta_json = $1 WHERE id = $2`, [
    JSON.stringify(nextMeta),
    identity.id,
  ]);
  await tx.execute(`UPDATE users SET updated_at = $1 WHERE id = $2`, [params.now, params.userId]);
  await tx.execute(
    `UPDATE password_reset_codes SET consumed_at = $1 WHERE user_id = $2 AND consumed_at IS NULL`,
    [params.now, params.userId]
  );

  return { maskedPhone: masked, pwdVersion: nextPwdVersion };
}

export async function updatePhoneUserPassword(
  db: DbClient,
  params: { userId: string; newPassword: string }
): Promise<{ maskedPhone: string; pwdVersion: number } | null> {
  const now = Date.now();
  return db.transaction((tx) =>
    applyPhonePasswordUpdateTx(tx, {
      userId: params.userId,
      newPassword: params.newPassword,
      now,
    })
  );
}

export async function createPasswordResetCode(
  db: DbClient,
  params: {
    secret: string;
    userId: string;
    phone: string;
    channel: 'sms' | 'guardian';
    issuedByUserId?: string | null;
    ttlMs: number;
  }
): Promise<{ id: string; code: string; expiresAt: number }> {
  const cleanPhone = params.phone.trim();
  const code = String(crypto.randomInt(100000, 1000000));
  const now = Date.now();
  const expiresAt = now + params.ttlMs;
  const id = `prc_${crypto.randomUUID()}`;
  const codeHash = hashResetCode(params.secret, cleanPhone, code);

  await db.transaction(async (tx) => {
    // Invalidate any previously issued unconsumed reset codes so only one code is active at a time.
    await tx.execute(
      `UPDATE password_reset_codes SET consumed_at = $1 WHERE user_id = $2 AND consumed_at IS NULL`,
      [now, params.userId]
    );

    await tx.execute(
      `INSERT INTO password_reset_codes (
        id, user_id, phone, code_hash, channel, issued_by_user_id,
        attempts, max_attempts, expires_at, consumed_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, 0, 5, $7, NULL, $8)`,
      [
        id,
        params.userId,
        cleanPhone,
        codeHash,
        params.channel,
        params.issuedByUserId ?? null,
        expiresAt,
        now,
      ]
    );
  });

  return { id, code, expiresAt };
}

export async function verifyAndResetPhonePassword(
  db: DbClient,
  params: { secret: string; phone: string; code: string; newPassword: string }
): Promise<
  | { ok: true; user: UserRow; maskedPhone: string; pwdVersion: number }
  | { ok: false; reason: 'INVALID_OR_EXPIRED' | 'TOO_MANY_ATTEMPTS' }
> {
  const cleanPhone = params.phone.trim();
  const cleanCode = params.code.trim();
  const now = Date.now();

  return db.transaction(async (tx) => {
    const identity = await findPhoneIdentityByPhone(tx, cleanPhone);
    if (!identity) {
      return { ok: false, reason: 'INVALID_OR_EXPIRED' };
    }

    const activeRows = await tx.query<{
      id: string;
      user_id: string;
      code_hash: string;
      attempts: number;
      max_attempts: number;
      expires_at: number;
    }>(
      `SELECT id, user_id, code_hash, attempts, max_attempts, expires_at
       FROM password_reset_codes
       WHERE phone = $1 AND consumed_at IS NULL AND expires_at > $2
       ORDER BY created_at DESC
       LIMIT 1`,
      [cleanPhone, now]
    );

    const matched = activeRows.find(
      (row) =>
        Number(row.attempts) < Number(row.max_attempts) &&
        verifyResetCodeHash(params.secret, cleanPhone, cleanCode, row.code_hash)
    );

    if (!matched) {
      const newest = activeRows[0];
      if (!newest) {
        return { ok: false, reason: 'INVALID_OR_EXPIRED' };
      }
      const prevAttempts = Number(newest.attempts);
      const maxAttempts = Number(newest.max_attempts);
      if (prevAttempts >= maxAttempts) {
        return { ok: false, reason: 'TOO_MANY_ATTEMPTS' };
      }
      await tx.execute(`UPDATE password_reset_codes SET attempts = attempts + 1 WHERE id = $1`, [
        newest.id,
      ]);
      if (prevAttempts + 1 >= maxAttempts) {
        return { ok: false, reason: 'TOO_MANY_ATTEMPTS' };
      }
      return { ok: false, reason: 'INVALID_OR_EXPIRED' };
    }

    const updated = await applyPhonePasswordUpdateTx(tx, {
      userId: identity.user_id,
      newPassword: params.newPassword,
      now,
    });
    if (!updated) {
      return { ok: false, reason: 'INVALID_OR_EXPIRED' };
    }

    const user = await tx.queryOne<UserRow>(`SELECT * FROM users WHERE id = $1`, [identity.user_id]);
    if (!user) {
      return { ok: false, reason: 'INVALID_OR_EXPIRED' };
    }

    return { ok: true, user, maskedPhone: updated.maskedPhone, pwdVersion: updated.pwdVersion };
  });
}
