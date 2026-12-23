import crypto from 'node:crypto';
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import type { ServerConfig } from '../config.js';
import type { DbClient } from '../db/database.js';
import {
  clearSessionCookie,
  requireAuth,
  setSessionCookie,
  signSessionToken,
} from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import type { SmsService } from '../services/smsService.js';
import {
  authenticatePhoneUser,
  createPasswordResetCode,
  findPhoneIdentityByPhone,
  findPhoneIdentityByUserId,
  getPhonePasswordVersion,
  getUserMaskedPhone,
  maskPhoneNumber,
  registerPhoneUser,
  safeJsonParse,
  updatePhoneUserPassword,
  upsertDevUser,
  upsertWeChatUser,
  verifyAndResetPhonePassword,
  verifyPasswordAsync,
  type UserRow,
} from '../services/userService.js';
import type { WeChatService } from '../services/wechatService.js';

function formatClientUser(
  row: {
    id: string;
    internal_email: string;
    display_name: string;
    avatar_id: string;
    photo_url: string | null;
    provider: string;
  },
  phone?: string | null
) {
  const provider: 'wechat' | 'phone' | 'dev' =
    row.provider === 'dev' ? 'dev' : row.provider === 'phone' ? 'phone' : 'wechat';
  return {
    uid: row.id,
    displayName: row.display_name || '同学',
    email: row.internal_email,
    photoURL: row.photo_url ?? null,
    provider,
    phone: phone ?? null,
    wechatBound: provider === 'wechat',
  };
}

function sanitizeReturnHash(raw: unknown): string {
  if (typeof raw !== 'string') return '#/';
  const trimmed = raw.trim();
  if (trimmed.startsWith('#/')) return trimmed.slice(0, 240);
  if (trimmed.startsWith('/#/')) return trimmed.slice(1, 241);
  return '#/';
}

export function createAuthRouter(deps: {
  db: DbClient;
  config: ServerConfig;
  wechatService: WeChatService;
  smsService: SmsService;
}): Router {
  const { db, config, wechatService, smsService } = deps;
  const router = Router();
  const qrLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 30 });
  const phoneLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 25 });
  const phoneLoginAccountLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 10,
    keyFn: (req) => {
      const raw = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
      return raw ? `login:${raw}` : `login-ip:${req.ip || 'anon'}`;
    },
  });
  const resetCodeLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 10 });
  const resetPwdLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 15 });

  router.get('/me', async (req, res) => {
    if (!req.authUser) {
      res.json({ user: null });
      return;
    }
    const row = await db.queryOne<UserRow>(`SELECT * FROM users WHERE id = $1`, [req.authUser.id]);
    if (!row) {
      res.json({ user: null });
      return;
    }
    const maskedPhone = await getUserMaskedPhone(db, row.id);
    res.json({ user: formatClientUser(row, maskedPhone) });
  });

  const phoneRegisterSchema = z.object({
    phone: z.string().regex(/^1[3-9]\d{9}$/, '请输入合法的 11 位中国大陆手机号'),
    password: z.string().min(6, '密码至少需要 6 位').max(64, '密码不能超过 64 位'),
    displayName: z.string().max(32).optional(),
    grade: z.enum(['G6', 'G7']).optional(),
  });

  router.post('/phone/register', phoneLimiter, async (req, res) => {
    const parsed = phoneRegisterSchema.safeParse(req.body || {});
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message || '请检查手机号和密码格式';
      res.status(400).json({ error: 'INVALID_PARAMS', message: firstIssue });
      return;
    }

    try {
      const user = await registerPhoneUser(db, parsed.data);
      const token = signSessionToken({ sub: user.id, provider: 'phone', pv: 0 }, config);
      setSessionCookie(res, token, config);
      res.json({ user: formatClientUser(user, maskPhoneNumber(parsed.data.phone)) });
    } catch (err) {
      if (err instanceof Error && err.message === 'PHONE_ALREADY_REGISTERED') {
        res.status(409).json({ error: 'PHONE_ALREADY_REGISTERED', message: '该手机号已注册，请直接登录' });
        return;
      }
      console.error('[auth/phone/register] failed:', err);
      res.status(500).json({ error: 'REGISTER_FAILED', message: '注册失败，请稍后重试' });
    }
  });

  const phoneLoginSchema = z.object({
    phone: z.string().regex(/^1[3-9]\d{9}$/, '请输入合法的 11 位中国大陆手机号'),
    password: z.string().min(1, '请输入密码').max(64),
  });

  router.post('/phone/login', phoneLimiter, phoneLoginAccountLimiter, async (req, res) => {
    const parsed = phoneLoginSchema.safeParse(req.body || {});
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message || '请输入合法的手机号与密码';
      res.status(400).json({ error: 'INVALID_PARAMS', message: firstIssue });
      return;
    }

    const user = await authenticatePhoneUser(db, parsed.data);
    if (!user) {
      res.status(401).json({ error: 'INVALID_CREDENTIALS', message: '手机号或密码错误' });
      return;
    }

    const pwdVersion = await getPhonePasswordVersion(db, user.id);
    const token = signSessionToken({ sub: user.id, provider: 'phone', pv: pwdVersion }, config);
    setSessionCookie(res, token, config);
    res.json({ user: formatClientUser(user, maskPhoneNumber(parsed.data.phone)) });
  });

  const phoneResetCodeSchema = z.object({
    phone: z.string().regex(/^1[3-9]\d{9}$/, '请输入合法的 11 位中国大陆手机号'),
  });

  router.post('/phone/reset-code', resetCodeLimiter, async (req, res) => {
    const parsed = phoneResetCodeSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'INVALID_PHONE',
        message: parsed.error.issues[0]?.message || '请输入合法的 11 位中国大陆手机号',
      });
      return;
    }

    if (!smsService.isConfigured()) {
      res.status(503).json({
        error: 'SMS_NOT_CONFIGURED',
        message: '暂未开通短信验证码服务，请让已绑定家长在「家长督学看板」为您重置密码或生成 6 位重置码',
      });
      return;
    }

    const cleanPhone = parsed.data.phone;
    const identity = await findPhoneIdentityByPhone(db, cleanPhone);
    if (!identity) {
      res.status(404).json({ error: 'PHONE_NOT_REGISTERED', message: '该手机号尚未注册' });
      return;
    }

    const now = Date.now();
    const latestSms = await db.queryOne<{ created_at: number }>(
      `SELECT created_at FROM password_reset_codes
       WHERE phone = $1 AND channel = 'sms'
       ORDER BY created_at DESC LIMIT 1`,
      [cleanPhone]
    );
    if (latestSms && now - Number(latestSms.created_at) < 60_000) {
      const retryAfterSec = Math.max(1, Math.ceil((60_000 - (now - Number(latestSms.created_at))) / 1000));
      res.status(429).json({
        error: 'COOLDOWN_ACTIVE',
        retryAfterSec,
        message: `发送过于频繁，请 ${retryAfterSec} 秒后再试`,
      });
      return;
    }

    const dayAgo = now - 24 * 60 * 60 * 1000;
    const dailyRow = await db.queryOne<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt FROM password_reset_codes
       WHERE phone = $1 AND channel = 'sms' AND created_at > $2`,
      [cleanPhone, dayAgo]
    );
    if (Number(dailyRow?.cnt || 0) >= 5) {
      res.status(429).json({
        error: 'DAILY_SMS_LIMIT',
        message: '今日短信验证码发送次数已达上限，请明天再试或联系已绑定家长在督学看板协助重置',
      });
      return;
    }

    const created = await createPasswordResetCode(db, {
      secret: config.jwtSecret,
      userId: identity.user_id,
      phone: cleanPhone,
      channel: 'sms',
      ttlMs: 10 * 60 * 1000,
    });

    try {
      await smsService.sendPasswordResetCode(cleanPhone, created.code);
      res.json({ ok: true, cooldownSec: 60, expiresAt: created.expiresAt });
    } catch (err) {
      console.error('[auth/phone/reset-code] SMS delivery failed:', err);
      await db.execute(`UPDATE password_reset_codes SET consumed_at = $1 WHERE id = $2`, [
        Date.now(),
        created.id,
      ]);
      res.status(502).json({
        error: 'SMS_SEND_FAILED',
        message: '短信发送失败，请稍后重试或联系已绑定家长在督学看板协助重置',
      });
    }
  });

  const phoneResetPasswordSchema = z.object({
    phone: z.string().regex(/^1[3-9]\d{9}$/, '请输入合法的 11 位中国大陆手机号'),
    code: z.string().regex(/^\d{6}$/, '请输入 6 位数字验证码或重置码'),
    newPassword: z.string().min(6, '新密码至少需要 6 位').max(64, '新密码不能超过 64 位'),
  });

  router.post('/phone/reset-password', resetPwdLimiter, async (req, res) => {
    const parsed = phoneResetPasswordSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'INVALID_PARAMS',
        message: parsed.error.issues[0]?.message || '请检查手机号、重置码与新密码格式',
      });
      return;
    }

    const result = await verifyAndResetPhonePassword(db, {
      secret: config.jwtSecret,
      phone: parsed.data.phone,
      code: parsed.data.code,
      newPassword: parsed.data.newPassword,
    });

    if (!result.ok) {
      const message =
        result.reason === 'TOO_MANY_ATTEMPTS'
          ? '验证码错误次数过多，请重新获取重置码'
          : '验证码或重置码错误或已过期，请核对后重试';
      res.status(400).json({ error: result.reason, message });
      return;
    }

    const token = signSessionToken(
      { sub: result.user.id, provider: 'phone', pv: result.pwdVersion },
      config
    );
    setSessionCookie(res, token, config);
    res.json({ ok: true, user: formatClientUser(result.user, result.maskedPhone) });
  });

  const phoneChangePasswordSchema = z.object({
    currentPassword: z.string().min(1, '请输入当前密码').max(64),
    newPassword: z.string().min(6, '新密码至少需要 6 位').max(64, '新密码不能超过 64 位'),
  });

  router.post('/phone/change-password', requireAuth, resetPwdLimiter, async (req, res) => {
    const parsed = phoneChangePasswordSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'INVALID_PARAMS',
        message: parsed.error.issues[0]?.message || '请检查密码格式',
      });
      return;
    }

    const identity = await findPhoneIdentityByUserId(db, req.authUser!.id);
    if (!identity) {
      res.status(400).json({ error: 'NOT_PHONE_ACCOUNT', message: '当前账号未启用手机号密码登录' });
      return;
    }

    const meta = safeJsonParse<{ passwordHash?: string }>(identity.meta_json, {});
    if (!meta.passwordHash || !(await verifyPasswordAsync(parsed.data.currentPassword, meta.passwordHash))) {
      res.status(401).json({ error: 'INVALID_CURRENT_PASSWORD', message: '当前密码不正确' });
      return;
    }

    const updated = await updatePhoneUserPassword(db, {
      userId: req.authUser!.id,
      newPassword: parsed.data.newPassword,
    });
    if (updated) {
      const token = signSessionToken(
        { sub: req.authUser!.id, provider: 'phone', pv: updated.pwdVersion },
        config
      );
      setSessionCookie(res, token, config);
    }
    res.json({ ok: true });
  });

  router.post('/logout', (_req, res) => {
    clearSessionCookie(res, config);
    res.json({ ok: true });
  });

  router.get('/wechat/authorize', (req, res) => {
    if (!wechatService.isConfigured()) {
      res.status(503).json({ error: 'WECHAT_NOT_CONFIGURED', message: '微信服务号未配置' });
      return;
    }

    const returnHash = sanitizeReturnHash(req.query.returnTo);
    const nonce = crypto.randomBytes(12).toString('hex');
    const stateToken = jwt.sign({ nonce, returnHash }, config.jwtSecret, { expiresIn: '10m' });

    res.cookie('k12_wx_state', nonce, {
      httpOnly: true,
      secure: config.isProduction,
      sameSite: 'lax',
      path: '/',
      maxAge: 10 * 60 * 1000,
    });

    const callbackUrl = `${config.appOrigin}/api/auth/wechat/callback`;
    const authUrl = wechatService.buildOAuthAuthorizeUrl({
      redirectUri: callbackUrl,
      state: stateToken,
    });
    res.redirect(302, authUrl);
  });

  router.get('/wechat/callback', async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    const stateStr = typeof req.query.state === 'string' ? req.query.state.trim() : '';
    const cookieNonce = req.cookies?.k12_wx_state;

    if (!code || !stateStr) {
      res.redirect(302, `${config.appOrigin}/#/?auth_error=missing_code`);
      return;
    }

    let returnHash = '#/';
    try {
      const parsed = jwt.verify(stateStr, config.jwtSecret) as { nonce: string; returnHash?: string };
      if (!cookieNonce || parsed.nonce !== cookieNonce) {
        res.redirect(302, `${config.appOrigin}/#/?auth_error=invalid_state`);
        return;
      }
      returnHash = sanitizeReturnHash(parsed.returnHash);
    } catch {
      res.redirect(302, `${config.appOrigin}/#/?auth_error=expired_state`);
      return;
    }

    res.clearCookie('k12_wx_state', { path: '/' });

    try {
      const wxInfo = await wechatService.exchangeOAuthCode(code);
      const user = await upsertWeChatUser(db, wxInfo);
      const sessionJwt = signSessionToken({ sub: user.id, provider: 'wechat' }, config);
      setSessionCookie(res, sessionJwt, config);
      res.redirect(302, `${config.appOrigin}/${returnHash}`);
    } catch (err) {
      console.error('[auth/wechat/callback] failed:', err);
      res.redirect(302, `${config.appOrigin}/#/?auth_error=wechat_oauth_failed`);
    }
  });

  router.post('/wechat/qr/create', qrLimiter, async (_req, res) => {
    if (!wechatService.isConfigured()) {
      res.status(503).json({ error: 'WECHAT_NOT_CONFIGURED', message: '微信服务号未配置，暂无法生成登录二维码' });
      return;
    }

    const now = Date.now();
    const expireSec = 300;
    const expiresAt = now + expireSec * 1000;
    const sceneId = `k12_${crypto.randomBytes(8).toString('hex')}`;

    try {
      const { qrDataUrl } = await wechatService.createLoginQrCode(sceneId, expireSec);
      await db.execute(
        `INSERT INTO wechat_qr_sessions (scene_id, status, user_id, expires_at, created_at, consumed_at)
         VALUES ($1, 'pending', NULL, $2, $3, NULL)`,
        [sceneId, expiresAt, now]
      );
      res.json({ sceneId, qrDataUrl, expiresAt });
    } catch (err) {
      console.error('[auth/wechat/qr/create] failed:', err);
      res.status(502).json({ error: 'WECHAT_QR_ERROR', message: '生成微信登录二维码失败' });
    }
  });

  router.get('/wechat/qr/status/:sceneId', async (req, res) => {
    const sceneId = (req.params.sceneId || '').trim();
    if (!sceneId || sceneId.length > 64) {
      res.status(400).json({ error: 'INVALID_SCENE_ID' });
      return;
    }

    const row = await db.queryOne<{
      scene_id: string;
      status: string;
      user_id: string | null;
      expires_at: number;
      consumed_at: number | null;
    }>(`SELECT scene_id, status, user_id, expires_at, consumed_at FROM wechat_qr_sessions WHERE scene_id = $1`, [
      sceneId,
    ]);

    if (!row) {
      res.status(404).json({ status: 'expired' });
      return;
    }

    const now = Date.now();
    if (now > Number(row.expires_at)) {
      res.json({ status: 'expired' });
      return;
    }

    if (row.status === 'confirmed' && row.user_id && !row.consumed_at) {
      const user = await db.queryOne<UserRow>(`SELECT * FROM users WHERE id = $1`, [row.user_id]);
      if (!user) {
        res.json({ status: 'expired' });
        return;
      }
      await db.execute(`UPDATE wechat_qr_sessions SET consumed_at = $1 WHERE scene_id = $2`, [now, sceneId]);
      const token = signSessionToken({ sub: user.id, provider: 'wechat' }, config);
      setSessionCookie(res, token, config);
      res.json({ status: 'confirmed', user: formatClientUser(user) });
      return;
    }

    res.json({ status: row.consumed_at ? 'expired' : 'pending' });
  });

  const devLoginSchema = z.object({
    role: z.enum(['student', 'parent']).default('student'),
    suffix: z.string().max(24).optional(),
  });

  router.post('/dev-login', async (req, res) => {
    if (!config.enableDevAuth) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    const parsed = devLoginSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'INVALID_BODY' });
      return;
    }
    const user = await upsertDevUser(db, parsed.data);
    const token = signSessionToken({ sub: user.id, provider: 'dev' }, config);
    setSessionCookie(res, token, config);
    res.json({ user: formatClientUser(user) });
  });

  return router;
}
