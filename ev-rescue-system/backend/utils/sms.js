/**
 * 腾讯云短信 SMS v3（SendSms）真实通道
 * 文档：https://cloud.tencent.com/document/product/382/55981
 *
 * 纯 Node 内置 crypto + 全局 fetch 实现，无需引入 tencentcloud-sdk。
 * 全部配置走环境变量（密钥不入库、不入镜像）：
 *   TENCENT_SECRET_ID        腾讯云 SecretId
 *   TENCENT_SECRET_KEY       腾讯云 SecretKey
 *   SMS_SDK_APP_ID           短信应用 SdkAppId
 *   SMS_SIGN_NAME            已审核通过的签名，如「汇援充电救援」
 *   SMS_TEMPLATE_ID          默认模板 ID（模板内容形如：您的验证码为{1}...）
 *   SMS_TEMPLATE_ID_LOGIN    可选：登录场景专用模板
 *   SMS_TEMPLATE_ID_REGISTER 可选：注册场景专用模板
 *   SMS_REGION               可选，默认 ap-guangzhou
 */

const crypto = require('crypto');

const SERVICE = 'sms';
const HOST = 'sms.tencentcloudapi.com';
const VERSION = '2021-01-11';
const ACTION = 'SendSms';
const DEFAULT_REGION = 'ap-guangzhou';
const REQUEST_TIMEOUT_MS = 8000;

function getConfig() {
  return {
    secretId: String(process.env.TENCENT_SECRET_ID || '').trim(),
    secretKey: String(process.env.TENCENT_SECRET_KEY || '').trim(),
    sdkAppId: String(process.env.SMS_SDK_APP_ID || '').trim(),
    signName: String(process.env.SMS_SIGN_NAME || '').trim(),
    defaultTemplateId: String(process.env.SMS_TEMPLATE_ID || '').trim(),
    loginTemplateId: String(process.env.SMS_TEMPLATE_ID_LOGIN || '').trim(),
    registerTemplateId: String(process.env.SMS_TEMPLATE_ID_REGISTER || '').trim(),
    region: String(process.env.SMS_REGION || DEFAULT_REGION).trim()
  };
}

function isConfigured() {
  const c = getConfig();
  return Boolean(c.secretId && c.secretKey && c.sdkAppId && c.signName && c.defaultTemplateId);
}

function sha256Hex(message) {
  return crypto.createHash('sha256').update(message).digest('hex');
}

function hmacSha256(key, message) {
  return crypto.createHmac('sha256', key).update(message).digest();
}

/**
 * TC3-HMAC-SHA256 签名并发起请求
 * 签名规则：https://cloud.tencent.com/document/api/213/30654
 */
async function callTencentApi(payloadObj) {
  const cfg = getConfig();
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10); // UTC 日期
  const payload = JSON.stringify(payloadObj);

  // 1. 拼接规范请求串
  const httpRequestMethod = 'POST';
  const canonicalUri = '/';
  const canonicalQueryString = '';
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${HOST}\nx-tc-action:${ACTION.toLowerCase()}\n`;
  const signedHeaders = 'content-type;host;x-tc-action';
  const hashedRequestPayload = sha256Hex(payload);
  const canonicalRequest = [
    httpRequestMethod,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    hashedRequestPayload
  ].join('\n');

  // 2. 拼接待签名字符串
  const credentialScope = `${date}/${SERVICE}/tc3_request`;
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(timestamp),
    credentialScope,
    sha256Hex(canonicalRequest)
  ].join('\n');

  // 3. 计算签名
  const secretDate = hmacSha256('TC3' + cfg.secretKey, date);
  const secretService = hmacSha256(secretDate, SERVICE);
  const secretSigning = hmacSha256(secretService, 'tc3_request');
  const signature = crypto.createHmac('sha256', secretSigning).update(stringToSign).digest('hex');

  // 4. 拼接 Authorization
  const authorization =
    'TC3-HMAC-SHA256 ' +
    `Credential=${cfg.secretId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response;
  let body;
  try {
    response = await fetch(`https://${HOST}`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Host: HOST,
        Authorization: authorization,
        'X-TC-Action': ACTION,
        'X-TC-Version': VERSION,
        'X-TC-Timestamp': String(timestamp),
        'X-TC-Region': cfg.region
      },
      body
    });
    body = await response.json();
  } catch (error) {
    const message = error && error.name === 'AbortError'
      ? '短信服务请求超时，请稍后重试'
      : '短信服务网络异常，请稍后重试';
    throw new Error(message);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok || !body || body.Response.Error) {
    const errMsg = body && body.Response && body.Response.Error
      ? `${body.Response.Error.Code}: ${body.Response.Error.Message}`
      : `短信服务异常（HTTP ${response ? response.status : 'unknown'}）`;
    throw new Error(errMsg);
  }
  return body.Response;
}

/**
 * 发送验证码短信
 * @param {string} phone 11 位手机号
 * @param {string} code 6 位验证码
 * @param {string} scene login | register
 * @returns {{ ok:boolean, message:string, serialNo?:string }}
 */
async function sendVerifyCode(phone, code, scene = 'login') {
  if (!isConfigured()) {
    return { ok: false, message: '短信通道尚未配置（缺少腾讯云短信环境变量），请联系管理员' };
  }
  const cfg = getConfig();
  let templateId = cfg.defaultTemplateId;
  if (scene === 'login' && cfg.loginTemplateId) templateId = cfg.loginTemplateId;
  if (scene === 'register' && cfg.registerTemplateId) templateId = cfg.registerTemplateId;

  const payload = {
    SmsSdkAppId: cfg.sdkAppId,
    SignName: cfg.signName,
    TemplateId: templateId,
    TemplateParamSet: [String(code)],
    PhoneNumberSet: [`+86${phone}`]
  };

  const resp = await callTencentApi(payload);
  const item = resp.SendStatusSet && resp.SendStatusSet[0];
  if (!item || item.Code !== 'Ok') {
    return { ok: false, message: `短信下发失败：${item ? item.Code + ' ' + item.Message : '未知错误'}` };
  }
  return { ok: true, message: '验证码已发送，请注意查收短信', serialNo: item.SerialNo || '' };
}

module.exports = {
  isConfigured,
  sendVerifyCode,
  getConfig
};
