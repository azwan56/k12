import crypto from 'node:crypto';
import type { ServerConfig } from '../config.js';
import type { FetchLike } from './wechatService.js';

function percentEncode(value: string): string {
  return encodeURIComponent(value)
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A')
    .replace(/%7E/g, '~');
}

function formatUtcTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export class SmsService {
  private readonly accessKeyId: string;
  private readonly accessKeySecret: string;
  private readonly signName: string;
  private readonly templateCode: string;
  private readonly endpoint: string;
  private readonly fetchImpl: FetchLike;

  constructor(config: ServerConfig, fetchImpl?: FetchLike) {
    this.accessKeyId = config.aliyunSmsAccessKeyId;
    this.accessKeySecret = config.aliyunSmsAccessKeySecret;
    this.signName = config.aliyunSmsSignName;
    this.templateCode = config.aliyunSmsTemplateCode;
    this.endpoint = config.aliyunSmsEndpoint || 'https://dysmsapi.aliyuncs.com';
    this.fetchImpl = fetchImpl ?? fetch;
  }

  isConfigured(): boolean {
    return Boolean(
      this.accessKeyId && this.accessKeySecret && this.signName && this.templateCode
    );
  }

  async sendPasswordResetCode(phone: string, code: string): Promise<void> {
    if (!this.isConfigured()) {
      throw new Error('SMS_NOT_CONFIGURED');
    }

    const params: Record<string, string> = {
      AccessKeyId: this.accessKeyId,
      Action: 'SendSms',
      Format: 'JSON',
      PhoneNumbers: phone,
      SignName: this.signName,
      SignatureMethod: 'HMAC-SHA1',
      SignatureNonce: crypto.randomUUID(),
      SignatureVersion: '1.0',
      TemplateCode: this.templateCode,
      TemplateParam: JSON.stringify({ code }),
      Timestamp: formatUtcTimestamp(),
      Version: '2017-05-25',
    };

    const sortedKeys = Object.keys(params).sort();
    const canonicalQuery = sortedKeys
      .map((k) => `${percentEncode(k)}=${percentEncode(params[k])}`)
      .join('&');
    const stringToSign = `POST&%2F&${percentEncode(canonicalQuery)}`;
    const signature = crypto
      .createHmac('sha1', `${this.accessKeySecret}&`)
      .update(stringToSign)
      .digest('base64');

    const body = `${canonicalQuery}&Signature=${percentEncode(signature)}`;
    const res = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });

    const text = await res.text();
    let payload: { Code?: string; Message?: string } = {};
    if (text) {
      try {
        payload = JSON.parse(text) as { Code?: string; Message?: string };
      } catch {
        // Fallback when provider returns non-JSON body
      }
    }

    if (!res.ok || payload.Code !== 'OK') {
      throw new Error(
        `ALIYUN_SMS_FAILED (${payload.Code || res.status}): ${payload.Message || text || 'Unknown error'}`
      );
    }
  }
}
