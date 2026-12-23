import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createDbClient } from '../db/database.js';
import { ensureSchema } from '../db/schema.js';
import { cleanupExpiredRecords } from '../services/cleanupService.js';
import type { OpenAICompatClient } from '../services/qwenService.js';

async function startTestServer(options?: {
  wechatFetch?: typeof fetch;
  smsFetch?: typeof fetch;
  webhookFetch?: typeof fetch;
  qwenClient?: OpenAICompatClient;
  wechatOAuthEnabled?: boolean;
  smsConfigured?: boolean;
}) {
  const db = createDbClient({ sqlitePath: ':memory:' });
  await ensureSchema(db);
  const config = loadConfig({
    nodeEnv: 'test',
    jwtSecret: 'test-jwt-secret-with-at-least-32-chars',
    enableDevAuth: true,
    wechatAppId: 'wx_test_appid',
    wechatAppSecret: 'wx_test_secret',
    wechatWebhookToken: 'wx_test_token',
    wechatOAuthEnabled: options?.wechatOAuthEnabled,
    aliyunSmsAccessKeyId: options?.smsConfigured ? 'LTAI_test_key' : '',
    aliyunSmsAccessKeySecret: options?.smsConfigured ? 'test_sms_secret_key_value' : '',
    aliyunSmsSignName: options?.smsConfigured ? '万跑科技' : '',
    aliyunSmsTemplateCode: options?.smsConfigured ? 'SMS_123456789' : '',
    dashscopeApiKey: 'sk-test-dashscope',
    appOrigin: 'https://k12.vanpower.net',
    allowedOrigins: ['https://k12.vanpower.net', 'http://localhost:3000'],
  });

  const app = createApp({
    db,
    config,
    wechatFetch: options?.wechatFetch,
    smsFetch: options?.smsFetch,
    webhookFetch: options?.webhookFetch,
    qwenClient: options?.qwenClient,
  });

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    db,
    config,
    close: async () => {
      server.close();
      await db.close();
    },
  };
}

function extractSessionCookie(res: Response): string {
  const setCookies = res.headers.getSetCookie?.() || [];
  for (const c of setCookies) {
    if (c.startsWith('k12_cn_session=')) {
      return c.split(';')[0];
    }
  }
  const single = res.headers.get('set-cookie');
  if (single && single.startsWith('k12_cn_session=')) {
    return single.split(';')[0];
  }
  return '';
}

test('health, dev-login, profile/rewards sync, and logout flow', async () => {
  const srv = await startTestServer();
  try {
    const health = await fetch(`${srv.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.region, 'cn');
    assert.equal(health.dbDialect, 'sqlite');
    assert.equal(health.devAuthEnabled, true);

    const loginRes = await fetch(`${srv.baseUrl}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'student' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractSessionCookie(loginRes);
    assert.ok(cookie.startsWith('k12_cn_session='));

    const meRes = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Cookie: cookie },
    });
    const meJson = await meRes.json();
    assert.equal(meJson.user.uid, 'dev_student');
    assert.equal(meJson.user.email, 'u_dev_student@wechat.vanpower.net');

    const putProfileRes = await fetch(`${srv.baseUrl}/api/user/profile`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        displayName: '小王同学',
        avatarId: 'rocket',
        grade: 'G7',
        updatedAt: Date.now(),
      }),
    });
    assert.equal(putProfileRes.status, 200);

    const stateRes = await fetch(`${srv.baseUrl}/api/user/state`, {
      headers: { Cookie: cookie },
    });
    const stateJson = await stateRes.json();
    assert.equal(stateJson.profile.displayName, '小王同学');
    assert.equal(stateJson.profile.grade, 'G7');

    const logoutRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    assert.equal(logoutRes.status, 200);
  } finally {
    await srv.close();
  }
});

test('guardian invite code binding, parent RBAC access, and activity idempotency', async () => {
  const srv = await startTestServer();
  try {
    const parentLogin = await fetch(`${srv.baseUrl}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'parent' }),
    });
    const parentCookie = extractSessionCookie(parentLogin);

    const studentLogin = await fetch(`${srv.baseUrl}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'student' }),
    });
    const studentCookie = extractSessionCookie(studentLogin);

    const outsiderLogin = await fetch(`${srv.baseUrl}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'parent', suffix: 'outsider' }),
    });
    const outsiderCookie = extractSessionCookie(outsiderLogin);

    // Parent creates 6-digit invite
    const invRes = await fetch(`${srv.baseUrl}/api/guardian/invites`, {
      method: 'POST',
      headers: { Cookie: parentCookie },
    });
    assert.equal(invRes.status, 200);
    const { code } = await invRes.json();
    assert.match(code, /^\d{6}$/);

    // Parent cannot bind self
    const selfAccept = await fetch(`${srv.baseUrl}/api/guardian/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
      body: JSON.stringify({ code }),
    });
    assert.equal(selfAccept.status, 400);

    // Student accepts invite
    const acceptRes = await fetch(`${srv.baseUrl}/api/guardian/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
      body: JSON.stringify({ code }),
    });
    assert.equal(acceptRes.status, 200);
    const { link } = await acceptRes.json();
    assert.equal(link.parentUid, 'dev_parent');
    assert.equal(link.studentUid, 'dev_student');

    // Student submits completed activity
    const now = Date.now();
    const actPayload = {
      activity: {
        id: 'act_math_1',
        studentUid: 'dev_student',
        studentEmail: 'u_dev_student@wechat.vanpower.net',
        studentEmailEncoded: 'u_dev_student%40wechat.vanpower.net',
        type: 'practice',
        subjectId: 'shanghai-math',
        title: '上海数学 · 每日练习',
        grade: 'G6',
        score: 7,
        maxScore: 8,
        accuracyPct: 88,
        durationSec: 120,
        summary: '答对 7/8 题',
        aiFeedback: null,
        essayContent: null,
        difficulty: 'standard',
        weakPoints: [],
        questionItems: [],
        wordItems: [],
        createdAt: now,
        updatedAt: now,
      },
      summary: {
        studentUid: 'dev_student',
        studentEmail: 'u_dev_student@wechat.vanpower.net',
        studentEmailEncoded: 'u_dev_student%40wechat.vanpower.net',
        displayName: '测试同学',
        avatarId: 'owl',
        photoURL: null,
        grade: 'G6',
        updatedAt: now,
        lastActivityAt: now,
        rewardsSummary: {
          coins: 24,
          xp: 15,
          activeTitleId: 'rookie',
          streakCurrent: 1,
          streakLongest: 1,
          lastCompletedDate: '2026-11-26',
          dailyDate: '2026-11-26',
          dailyTasks: { practice: true, wordsmith: false, challenge: false },
          dailyGoalAwarded: false,
          pendingRedemptionsCount: 0,
        },
        subjectStats: {},
        mathGeniusProfile: null,
        wordsmithStats: null,
        humanityProgress: null,
      },
      isComplete: true,
    };

    const postAct = await fetch(`${srv.baseUrl}/api/progress/me/activities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
      body: JSON.stringify(actPayload),
    });
    assert.equal(postAct.status, 200);
    assert.equal((await postAct.json()).skipped, false);

    // Duplicate/stale overwrite of completed activity is skipped
    const staleAct = await fetch(`${srv.baseUrl}/api/progress/me/activities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
      body: JSON.stringify({ ...actPayload, isComplete: false }),
    });
    assert.equal(staleAct.status, 200);
    assert.equal((await staleAct.json()).skipped, true);

    // Linked parent can read progress
    const parentRead = await fetch(`${srv.baseUrl}/api/parent/students/dev_student/progress`, {
      headers: { Cookie: parentCookie },
    });
    assert.equal(parentRead.status, 200);
    const parentData = await parentRead.json();
    assert.equal(parentData.activities.length, 1);
    assert.equal(parentData.activities[0].score, 7);

    // Unlinked outsider is blocked with 403
    const outsiderRead = await fetch(`${srv.baseUrl}/api/parent/students/dev_student/progress`, {
      headers: { Cookie: outsiderCookie },
    });
    assert.equal(outsiderRead.status, 403);
  } finally {
    await srv.close();
  }
});

test('WeChat webhook verification and QR scan login flow', async () => {
  const mockWeChatFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/cgi-bin/token')) {
      return new Response(JSON.stringify({ access_token: 'mock_access_token', expires_in: 7200 }));
    }
    if (url.includes('/cgi-bin/qrcode/create')) {
      return new Response(JSON.stringify({ ticket: 't123', url: 'https://weixin.qq.com/q/mock123' }));
    }
    if (url.includes('/cgi-bin/user/info')) {
      return new Response(
        JSON.stringify({
          openid: 'o_mock_openid_1',
          unionid: 'u_mock_unionid_1',
          nickname: '微信爸爸',
          headimgurl: 'https://thirdwx.qlogo.cn/mmopen/avatar.jpg',
        })
      );
    }
    return new Response('{}', { status: 404 });
  };

  const srv = await startTestServer({ wechatFetch: mockWeChatFetch });
  try {
    // 1. Webhook GET signature check
    const timestamp = '1700000000';
    const nonce = 'nonce123';
    const sig = crypto
      .createHash('sha1')
      .update(['wx_test_token', timestamp, nonce].sort().join(''))
      .digest('hex');

    const verifyRes = await fetch(
      `${srv.baseUrl}/api/wechat/webhook?signature=${sig}&timestamp=${timestamp}&nonce=${nonce}&echostr=hello_wx`
    );
    assert.equal(verifyRes.status, 200);
    assert.equal(await verifyRes.text(), 'hello_wx');

    // 2. Create QR login session
    const qrRes = await fetch(`${srv.baseUrl}/api/auth/wechat/qr/create`, { method: 'POST' });
    assert.equal(qrRes.status, 200);
    const { sceneId, qrDataUrl } = await qrRes.json();
    assert.ok(qrDataUrl.startsWith('data:image/png;base64,'));

    // 3. Pending before scan
    const poll1 = await fetch(`${srv.baseUrl}/api/auth/wechat/qr/status/${sceneId}`);
    assert.equal((await poll1.json()).status, 'pending');

    // 4. Simulate WeChat pushing SCAN XML webhook
    const xml = `<xml>
      <ToUserName><![CDATA[gh_service]]></ToUserName>
      <FromUserName><![CDATA[o_mock_openid_1]]></FromUserName>
      <CreateTime>1700000001</CreateTime>
      <MsgType><![CDATA[event]]></MsgType>
      <Event><![CDATA[SCAN]]></Event>
      <EventKey><![CDATA[${sceneId}]]></EventKey>
    </xml>`;

    const hookPost = await fetch(
      `${srv.baseUrl}/api/wechat/webhook?signature=${sig}&timestamp=${timestamp}&nonce=${nonce}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml' },
        body: xml,
      }
    );
    assert.equal(hookPost.status, 200);
    const replyXml = await hookPost.text();
    assert.ok(replyXml.includes('登录成功'));

    // 5. Polling confirms and sets HttpOnly session cookie
    const poll2 = await fetch(`${srv.baseUrl}/api/auth/wechat/qr/status/${sceneId}`);
    assert.equal(poll2.status, 200);
    const poll2Json = await poll2.json();
    assert.equal(poll2Json.status, 'confirmed');
    assert.equal(poll2Json.user.displayName, '微信爸爸');
    const wxCookie = extractSessionCookie(poll2);
    assert.ok(wxCookie.startsWith('k12_cn_session='));
  } finally {
    await srv.close();
  }
});

test('Qwen AI endpoints enforce enable_thinking=false, parse wrapped JSON, and cache Wordsmith dictionary', async () => {
  let llmCalls = 0;
  const seenThinkingFlags: unknown[] = [];

  const mockQwen: OpenAICompatClient = {
    chat: {
      completions: {
        create: async (body) => {
          llmCalls += 1;
          seenThinkingFlags.push(body.enable_thinking);
          const messages = (body.messages as Array<{ content: string }>) || [];
          const joined = messages.map((m) => m.content).join('\n');

          if (joined.includes('Provide dictionary JSON data')) {
            return {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      items: [
                        {
                          word: 'Resilient',
                          partOfSpeech: 'adjective',
                          definition: 'Able to recover quickly from hard times.',
                          synonyms: ['strong', 'tough'],
                        },
                      ],
                    }),
                  },
                },
              ],
            };
          }

          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    items: [
                      {
                        question: 'What is 3/4 + 1/4?',
                        options: ['1', '1/2', '3/2', '2'],
                        answerIndex: 0,
                        explanation: '3/4 + 1/4 = 4/4 = 1.',
                        topic: 'Fractions',
                        difficulty: 'foundation',
                      },
                    ],
                  }),
                },
              },
            ],
          };
        },
      },
    },
  };

  const srv = await startTestServer({ qwenClient: mockQwen });
  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'student' }),
    });
    const cookie = extractSessionCookie(loginRes);

    // Practice generation
    const pracRes = await fetch(`${srv.baseUrl}/api/ai/practice-questions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        subjectId: 'shanghai-math',
        grade: 'G6',
        difficulty: 'foundation',
        count: 1,
        recentStems: [],
      }),
    });
    assert.equal(pracRes.status, 200);
    const pracJson = await pracRes.json();
    assert.equal(pracJson.questions.length, 1);
    assert.equal(pracJson.questions[0].answerIndex, 0);

    // Wordsmith dictionary batch twice -> second call hits DB cache (no extra LLM call)
    const ws1 = await fetch(`${srv.baseUrl}/api/ai/wordsmith-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ words: ['Resilient'] }),
    });
    assert.equal(ws1.status, 200);
    assert.equal((await ws1.json()).data[0].word, 'Resilient');
    const callsAfterFirst = llmCalls;

    const ws2 = await fetch(`${srv.baseUrl}/api/ai/wordsmith-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ words: ['resilient'] }),
    });
    assert.equal(ws2.status, 200);
    assert.equal((await ws2.json()).data[0].word, 'Resilient');
    assert.equal(llmCalls, callsAfterFirst);
    assert.ok(seenThinkingFlags.every((f) => f === false));
  } finally {
    await srv.close();
  }
});

test('phone register, duplicate check, password login, and wechatOAuthEnabled toggle', async () => {
  const srv = await startTestServer({ wechatOAuthEnabled: false });
  try {
    const health = await fetch(`${srv.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.wechatConfigured, false);

    // Register phone user
    const regRes = await fetch(`${srv.baseUrl}/api/auth/phone/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: '13800138000',
        password: 'MySecretPassword123',
        displayName: '张同学',
        grade: 'G7',
      }),
    });
    assert.equal(regRes.status, 200);
    const regJson = await regRes.json();
    assert.equal(regJson.user.displayName, '张同学');
    assert.equal(regJson.user.provider, 'phone');
    assert.equal(regJson.user.phone, '138****8000');
    const regCookie = extractSessionCookie(regRes);
    assert.ok(regCookie.startsWith('k12_cn_session='));

    // Duplicate phone returns 409
    const dupRes = await fetch(`${srv.baseUrl}/api/auth/phone/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: '13800138000',
        password: 'AnotherPassword123',
      }),
    });
    assert.equal(dupRes.status, 409);

    // Wrong password returns 401
    const badLogin = await fetch(`${srv.baseUrl}/api/auth/phone/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: '13800138000',
        password: 'wrong-password',
      }),
    });
    assert.equal(badLogin.status, 401);

    // Correct password succeeds and /api/auth/me returns masked phone
    const okLogin = await fetch(`${srv.baseUrl}/api/auth/phone/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: '13800138000',
        password: 'MySecretPassword123',
      }),
    });
    assert.equal(okLogin.status, 200);
    const loginCookie = extractSessionCookie(okLogin);
    assert.ok(loginCookie.startsWith('k12_cn_session='));

    const meRes = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Cookie: loginCookie },
    });
    const meJson = await meRes.json();
    assert.equal(meJson.user.provider, 'phone');
    assert.equal(meJson.user.phone, '138****8000');
    assert.equal(meJson.user.displayName, '张同学');
  } finally {
    await srv.close();
  }
});

test('phone SMS reset flow, rate limits, attempt lockout, and unconfigured 503', async () => {
  // 1. Unconfigured SMS returns smsConfigured: false and 503 on reset-code
  const unconfSrv = await startTestServer({ smsConfigured: false });
  try {
    const h = await fetch(`${unconfSrv.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(h.smsConfigured, false);

    const unconfRes = await fetch(`${unconfSrv.baseUrl}/api/auth/phone/reset-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13911112222' }),
    });
    assert.equal(unconfRes.status, 503);
    assert.equal((await unconfRes.json()).error, 'SMS_NOT_CONFIGURED');
  } finally {
    await unconfSrv.close();
  }

  // 2. Configured SMS mock captures code & verifies full lifecycle
  const sentSmsBodies: string[] = [];
  const srv = await startTestServer({
    smsConfigured: true,
    smsFetch: (async (_url, init) => {
      sentSmsBodies.push(String(init?.body || ''));
      return new Response(JSON.stringify({ Code: 'OK', Message: 'OK' }), { status: 200 });
    }) as typeof fetch,
  });
  try {
    const h = await fetch(`${srv.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(h.smsConfigured, true);

    await fetch(`${srv.baseUrl}/api/auth/phone/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: '13911112222',
        password: 'OldPassword123',
        displayName: 'Monte',
      }),
    });

    // Unregistered phone -> 404
    const notFound = await fetch(`${srv.baseUrl}/api/auth/phone/reset-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13900000000' }),
    });
    assert.equal(notFound.status, 404);

    // Send SMS code
    const send1 = await fetch(`${srv.baseUrl}/api/auth/phone/reset-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13911112222' }),
    });
    assert.equal(send1.status, 200);
    assert.equal(sentSmsBodies.length, 1);

    // Cooldown triggers 429 within 60s
    const send2 = await fetch(`${srv.baseUrl}/api/auth/phone/reset-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13911112222' }),
    });
    assert.equal(send2.status, 429);
    assert.equal((await send2.json()).error, 'COOLDOWN_ACTIVE');

    const parsedParams = new URLSearchParams(sentSmsBodies[0]);
    assert.equal(parsedParams.get('PhoneNumbers'), '13911112222');
    assert.equal(parsedParams.get('Action'), 'SendSms');
    const code = JSON.parse(parsedParams.get('TemplateParam') || '{}').code;
    assert.match(code, /^\d{6}$/);

    // Wrong code 5 times -> locks on 5th try
    const badCode = code === '000000' ? '111111' : '000000';
    for (let i = 1; i <= 4; i++) {
      const r = await fetch(`${srv.baseUrl}/api/auth/phone/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '13911112222', code: badCode, newPassword: 'NewPassword999' }),
      });
      assert.equal(r.status, 400);
      assert.equal((await r.json()).error, 'INVALID_OR_EXPIRED');
    }
    const r5 = await fetch(`${srv.baseUrl}/api/auth/phone/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13911112222', code: badCode, newPassword: 'NewPassword999' }),
    });
    assert.equal(r5.status, 400);
    assert.equal((await r5.json()).error, 'TOO_MANY_ATTEMPTS');

    // Bypass cooldown in DB for clean test of valid reset
    await srv.db.execute(`UPDATE password_reset_codes SET created_at = created_at - 70000`);
    const send3 = await fetch(`${srv.baseUrl}/api/auth/phone/reset-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13911112222' }),
    });
    assert.equal(send3.status, 200);
    const code2 = JSON.parse(new URLSearchParams(sentSmsBodies[1]).get('TemplateParam') || '{}').code;

    // Reset with valid code succeeds & sets cookie
    const resetOk = await fetch(`${srv.baseUrl}/api/auth/phone/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13911112222', code: code2, newPassword: 'NewPassword999' }),
    });
    assert.equal(resetOk.status, 200);
    assert.ok(extractSessionCookie(resetOk).startsWith('k12_cn_session='));

    // Reusing code2 fails
    const reuse = await fetch(`${srv.baseUrl}/api/auth/phone/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13911112222', code: code2, newPassword: 'AnotherPwd111' }),
    });
    assert.equal(reuse.status, 400);

    // Old password rejected, new password accepted
    const oldLogin = await fetch(`${srv.baseUrl}/api/auth/phone/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13911112222', password: 'OldPassword123' }),
    });
    assert.equal(oldLogin.status, 401);

    const newLogin = await fetch(`${srv.baseUrl}/api/auth/phone/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13911112222', password: 'NewPassword999' }),
    });
    assert.equal(newLogin.status, 200);
  } finally {
    await srv.close();
  }
});

test('guardian-assisted student password reset and self-service change-password', async () => {
  const srv = await startTestServer({ smsConfigured: false });
  try {
    // Register student Monte, bound parent, and stranger parent
    const stuReg = await fetch(`${srv.baseUrl}/api/auth/phone/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13812345678', password: 'MonteInitialPwd', displayName: 'Monte' }),
    });
    const stuJson = await stuReg.json();
    const stuCookie = extractSessionCookie(stuReg);
    const monteUid = stuJson.user.uid;

    const parReg = await fetch(`${srv.baseUrl}/api/auth/phone/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800001111', password: 'ParentPwd123', displayName: 'Alex' }),
    });
    const parCookie = extractSessionCookie(parReg);

    const strangerReg = await fetch(`${srv.baseUrl}/api/auth/phone/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800002222', password: 'StrangerPwd123', displayName: 'Stranger' }),
    });
    const strangerCookie = extractSessionCookie(strangerReg);

    // Bind parent -> Monte
    const inv = await fetch(`${srv.baseUrl}/api/guardian/invites`, {
      method: 'POST',
      headers: { Cookie: parCookie },
    }).then((r) => r.json());
    const acc = await fetch(`${srv.baseUrl}/api/guardian/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: stuCookie },
      body: JSON.stringify({ code: inv.code }),
    });
    assert.equal(acc.status, 200);

    // Stranger cannot issue code or reset Monte's password -> 403
    const forbid1 = await fetch(`${srv.baseUrl}/api/guardian/students/${monteUid}/reset-code`, {
      method: 'POST',
      headers: { Cookie: strangerCookie },
    });
    assert.equal(forbid1.status, 403);
    const forbid2 = await fetch(`${srv.baseUrl}/api/guardian/students/${monteUid}/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: strangerCookie },
      body: JSON.stringify({ newPassword: 'HackedPassword' }),
    });
    assert.equal(forbid2.status, 403);

    // Bound parent issues 6-digit code -> Monte resets on login screen
    const issueRes = await fetch(`${srv.baseUrl}/api/guardian/students/${monteUid}/reset-code`, {
      method: 'POST',
      headers: { Cookie: parCookie },
    });
    assert.equal(issueRes.status, 200);
    const issueJson = await issueRes.json();
    assert.match(issueJson.code, /^\d{6}$/);
    assert.equal(issueJson.studentPhoneMasked, '138****5678');

    const stuResetRes = await fetch(`${srv.baseUrl}/api/auth/phone/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: '13812345678',
        code: issueJson.code,
        newPassword: 'MonteViaCode99',
      }),
    });
    assert.equal(stuResetRes.status, 200);

    // Bound parent directly resets Monte's password
    const directRes = await fetch(`${srv.baseUrl}/api/guardian/students/${monteUid}/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: parCookie },
      body: JSON.stringify({ newPassword: 'MonteDirect888' }),
    });
    assert.equal(directRes.status, 200);
    assert.equal((await directRes.json()).studentPhoneMasked, '138****5678');

    const directLogin = await fetch(`${srv.baseUrl}/api/auth/phone/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13812345678', password: 'MonteDirect888' }),
    });
    assert.equal(directLogin.status, 200);
    const newMonteCookie = extractSessionCookie(directLogin);

    // Authenticated self-service change-password
    const badChange = await fetch(`${srv.baseUrl}/api/auth/phone/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: newMonteCookie },
      body: JSON.stringify({ currentPassword: 'WrongCurrent', newPassword: 'MonteSelfChanged1' }),
    });
    assert.equal(badChange.status, 401);

    const okChange = await fetch(`${srv.baseUrl}/api/auth/phone/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: newMonteCookie },
      body: JSON.stringify({ currentPassword: 'MonteDirect888', newPassword: 'MonteSelfChanged1' }),
    });
    assert.equal(okChange.status, 200);

    const finalLogin = await fetch(`${srv.baseUrl}/api/auth/phone/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13812345678', password: 'MonteSelfChanged1' }),
    });
    assert.equal(finalLogin.status, 200);
  } finally {
    await srv.close();
  }
});

test('security hardening: x-powered-by disabled, AI auth required, session revocation, single active reset code, daily SMS cap', async () => {
  const sentSmsBodies: string[] = [];
  const srv = await startTestServer({
    smsConfigured: true,
    smsFetch: (async (_url, init) => {
      sentSmsBodies.push(String(init?.body || ''));
      return new Response(JSON.stringify({ Code: 'OK', Message: 'OK' }), { status: 200 });
    }) as typeof fetch,
  });
  try {
    // 1. Express X-Powered-By header is disabled
    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-powered-by'), null);

    // 2. Unauthenticated math AI endpoints return 401
    const mathQ = await fetch(`${srv.baseUrl}/api/ai/math-questions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(mathQ.status, 401);
    const mathFb = await fetch(`${srv.baseUrl}/api/ai/math-feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(mathFb.status, 401);

    // 3. Register student and parent, bind them
    const stuReg = await fetch(`${srv.baseUrl}/api/auth/phone/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13700001111', password: 'PasswordOne1', displayName: 'S' }),
    });
    const stuUid = (await stuReg.json()).user.uid;
    const oldStuCookie = extractSessionCookie(stuReg);

    const parReg = await fetch(`${srv.baseUrl}/api/auth/phone/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13700002222', password: 'ParentPass1', displayName: 'P' }),
    });
    const parCookie = extractSessionCookie(parReg);

    const inv = await fetch(`${srv.baseUrl}/api/guardian/invites`, {
      method: 'POST',
      headers: { Cookie: parCookie },
    }).then((r) => r.json());
    await fetch(`${srv.baseUrl}/api/guardian/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: oldStuCookie },
      body: JSON.stringify({ code: inv.code }),
    });

    // 4. Issuing a second reset code invalidates the first one
    const code1 = (
      await fetch(`${srv.baseUrl}/api/guardian/students/${stuUid}/reset-code`, {
        method: 'POST',
        headers: { Cookie: parCookie },
      }).then((r) => r.json())
    ).code;
    const code2 = (
      await fetch(`${srv.baseUrl}/api/guardian/students/${stuUid}/reset-code`, {
        method: 'POST',
        headers: { Cookie: parCookie },
      }).then((r) => r.json())
    ).code;

    const tryOldCode = await fetch(`${srv.baseUrl}/api/auth/phone/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13700001111', code: code1, newPassword: 'PasswordTwo2' }),
    });
    if (code1 !== code2) {
      assert.equal(tryOldCode.status, 400);
    }

    // 5. Resetting with code2 revokes oldStuCookie and issues a valid new cookie
    const resetOk = await fetch(`${srv.baseUrl}/api/auth/phone/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13700001111', code: code2, newPassword: 'PasswordTwo2' }),
    });
    assert.equal(resetOk.status, 200);
    const afterResetCookie = extractSessionCookie(resetOk);

    const oldMe = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Cookie: oldStuCookie },
    }).then((r) => r.json());
    assert.equal(oldMe.user, null);

    const newMe = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Cookie: afterResetCookie },
    }).then((r) => r.json());
    assert.equal(newMe.user.uid, stuUid);

    // 6. Self-service change-password revokes afterResetCookie and refreshes current cookie
    const changeOk = await fetch(`${srv.baseUrl}/api/auth/phone/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: afterResetCookie },
      body: JSON.stringify({ currentPassword: 'PasswordTwo2', newPassword: 'PasswordThree3' }),
    });
    assert.equal(changeOk.status, 200);
    const afterChangeCookie = extractSessionCookie(changeOk);

    const revokedMe = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Cookie: afterResetCookie },
    }).then((r) => r.json());
    assert.equal(revokedMe.user, null);

    const freshMe = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Cookie: afterChangeCookie },
    }).then((r) => r.json());
    assert.equal(freshMe.user.uid, stuUid);

    // 7. Guardian direct password reset revokes afterChangeCookie
    const gReset = await fetch(`${srv.baseUrl}/api/guardian/students/${stuUid}/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: parCookie },
      body: JSON.stringify({ newPassword: 'PasswordFour4' }),
    });
    assert.equal(gReset.status, 200);
    const revokedAfterGuardian = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Cookie: afterChangeCookie },
    }).then((r) => r.json());
    assert.equal(revokedAfterGuardian.user, null);

    // 8. Daily SMS cap (5 per phone per 24h)
    for (let i = 0; i < 5; i++) {
      await srv.db.execute(`UPDATE password_reset_codes SET created_at = created_at - 70000`);
      const s = await fetch(`${srv.baseUrl}/api/auth/phone/reset-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '13700001111' }),
      });
      assert.equal(s.status, 200);
    }
    await srv.db.execute(`UPDATE password_reset_codes SET created_at = created_at - 70000`);
    const s6 = await fetch(`${srv.baseUrl}/api/auth/phone/reset-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13700001111' }),
    });
    assert.equal(s6.status, 429);
    assert.equal((await s6.json()).error, 'DAILY_SMS_LIMIT');
    assert.equal(sentSmsBodies.length, 5);
  } finally {
    await srv.close();
  }
});

test('expired record cleanup and user/progress payload size limits', async () => {
  const srv = await startTestServer();
  try {
    const devRes = await fetch(`${srv.baseUrl}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'student' }),
    });
    const cookie = extractSessionCookie(devRes);
    const uid = (await devRes.json()).user.uid;

    // 1. Oversized rewards (>64KB), mathgenius-profile (>64KB), and progress summary (>200KB) return 413
    const big70k = 'x'.repeat(70 * 1024);
    const rBig = await fetch(`${srv.baseUrl}/api/user/rewards`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ blob: big70k }),
    });
    assert.equal(rBig.status, 413);

    const mBig = await fetch(`${srv.baseUrl}/api/user/mathgenius-profile`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ blob: big70k }),
    });
    assert.equal(mBig.status, 413);

    const pBig = await fetch(`${srv.baseUrl}/api/progress/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ summary: { blob: 'y'.repeat(210 * 1024) } }),
    });
    assert.equal(pBig.status, 413);

    // 2. cleanupExpiredRecords deletes stale rows while preserving recent/active ones
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    await srv.db.execute(
      `INSERT INTO wechat_qr_sessions (scene_id, status, user_id, expires_at, created_at, consumed_at)
       VALUES ('old_qr', 'pending', NULL, $1, $2, NULL), ('fresh_qr', 'pending', NULL, $3, $4, NULL)`,
      [now - 2 * day, now - 3 * day, now + 60_000, now]
    );
    await srv.db.execute(
      `INSERT INTO guardian_invites (code, parent_user_id, parent_name, expires_at, used_by_student_id, created_at)
       VALUES ('111111', $1, 'P', $2, NULL, $3), ('222222', $1, 'P', $4, NULL, $5)`,
      [uid, now - 2 * day, now - 3 * day, now + 60_000, now]
    );
    await srv.db.execute(
      `INSERT INTO password_reset_codes (id, user_id, phone, code_hash, channel, issued_by_user_id, attempts, max_attempts, expires_at, consumed_at, created_at)
       VALUES ('old_prc', $1, '13800000000', 'h', 'sms', NULL, 0, 5, $2, $2, $2),
              ('recent_sms', $1, '13800000000', 'h', 'sms', NULL, 0, 5, $3, $3, $3)`,
      [uid, now - 8 * day, now - 2 * 60 * 60 * 1000]
    );

    const summary = await cleanupExpiredRecords(srv.db, now);
    assert.deepEqual(summary, { qrSessions: 1, guardianInvites: 1, resetCodes: 1 });

    assert.ok(await srv.db.queryOne(`SELECT scene_id FROM wechat_qr_sessions WHERE scene_id = 'fresh_qr'`));
    assert.ok(await srv.db.queryOne(`SELECT code FROM guardian_invites WHERE code = '222222'`));
    assert.ok(await srv.db.queryOne(`SELECT id FROM password_reset_codes WHERE id = 'recent_sms'`));
  } finally {
    await srv.close();
  }
});

test('guardian webhook test endpoint validates URL, formats payloads, and handles upstream failure', async () => {
  const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
  let shouldFail = false;

  const srv = await startTestServer({
    webhookFetch: (async (url, init) => {
      captured.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response('ok', { status: shouldFail ? 500 : 200 });
    }) as typeof fetch,
  });
  try {
    // 1. Unauthenticated -> 401
    const unauth = await fetch(`${srv.baseUrl}/api/guardian/notify-settings/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'wecom', webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc' }),
    });
    assert.equal(unauth.status, 401);

    const loginRes = await fetch(`${srv.baseUrl}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'parent' }),
    });
    const cookie = extractSessionCookie(loginRes);

    // 2. Disallowed host -> 400
    const badHost = await fetch(`${srv.baseUrl}/api/guardian/notify-settings/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ channel: 'wecom', webhookUrl: 'https://evil.example.com/hook' }),
    });
    assert.equal(badHost.status, 400);

    // 3. Valid Feishu payload -> 200
    const okFeishu = await fetch(`${srv.baseUrl}/api/guardian/notify-settings/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ channel: 'feishu', webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test' }),
    });
    assert.equal(okFeishu.status, 200);
    assert.equal(captured[0].body.msg_type, 'text');

    // 4. Valid WeCom payload -> 200
    const okWecom = await fetch(`${srv.baseUrl}/api/guardian/notify-settings/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ channel: 'wecom', webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc' }),
    });
    assert.equal(okWecom.status, 200);
    assert.equal(captured[1].body.msgtype, 'text');

    // 5. Upstream failure -> 502
    shouldFail = true;
    const failRes = await fetch(`${srv.baseUrl}/api/guardian/notify-settings/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ channel: 'dingtalk', webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=xyz' }),
    });
    assert.equal(failRes.status, 502);
    assert.equal((await failRes.json()).error, 'WEBHOOK_TEST_FAILED');
  } finally {
    await srv.close();
  }
});
