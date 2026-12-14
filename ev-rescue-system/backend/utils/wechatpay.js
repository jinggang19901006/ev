/**
 * 微信支付 API v3（小程序 JSAPI）真实对接
 * 文档：https://wechatpay-api.gitbook.io/wechatpay-api-v3/
 *
 * 零额外依赖：Node 20 内置 crypto + 全局 fetch。
 * 全部敏感配置走环境变量（云托管控制台注入，不入库不入镜像）：
 *   WXPAY_APPID           小程序 AppID（缺省回退后台 KV wx_appid）
 *   WXPAY_MCHID           微信支付商户号（缺省回退 wx_merchant_id）
 *   WXPAY_API_V3_KEY      APIv3 密钥（32 位，缺省回退 wx_pay_key）
 *   WXPAY_SERIAL_NO       商户 API 证书序列号
 *   WXPAY_PRIVATE_KEY     商户 API 私钥（PEM 内容，支持 \n 字面量）
 *   WXPAY_NOTIFY_URL      支付回调公网地址，如 https://域名/api/payments/wechat/notify
 *   WXPAY_REFUND_NOTIFY_URL 退款回调（可选）
 */

const crypto = require('crypto');
const db = require('../db');

const BASE = 'https://api.mch.weixin.qq.com';
const USER_AGENT = 'ev-rescue-backend/1.0 (nodejs)';
const CERT_CACHE_TTL_MS = 10 * 60 * 1000;

function getConfig() {
  // 确定性归一化：兼容多行 PEM、含字面量 \n 的单行文本、头尾与正文粘连等各种粘贴形式。
  // 做法：先把字面量 \n 还原为真实换行，再剥离头尾标记与全部空白，按 64 字符重排为标准 PEM。
  const normalizePem = (raw) => {
    const s = String(raw || '').replace(/\\n/g, '\n');
    const isRsa = /-----BEGIN RSA PRIVATE KEY-----/.test(s);
    const body = s
      .replace(/-----BEGIN (RSA )?PRIVATE KEY-----/, '')
      .replace(/-----END (RSA )?PRIVATE KEY-----/, '')
      .replace(/\s+/g, '');
    if (!body) return '';
    const folded = body.match(/.{1,64}/g).join('\n');
    const tag = isRsa ? 'RSA PRIVATE KEY' : 'PRIVATE KEY';
    return `-----BEGIN ${tag}-----\n${folded}\n-----END ${tag}-----`;
  };
  return {
    appid: String(process.env.WXPAY_APPID || db.getConfig('wx_appid', '') || '').trim(),
    mchid: String(process.env.WXPAY_MCHID || db.getConfig('wx_merchant_id', '') || '').trim(),
    apiV3Key: String(process.env.WXPAY_API_V3_KEY || db.getConfig('wx_pay_key', '') || '').trim(),
    serialNo: String(process.env.WXPAY_SERIAL_NO || '').trim(),
    privateKey: normalizePem(process.env.WXPAY_PRIVATE_KEY || ''),
    notifyUrl: String(process.env.WXPAY_NOTIFY_URL || '').trim(),
    refundNotifyUrl: String(process.env.WXPAY_REFUND_NOTIFY_URL || '').trim()
  };
}

function isConfigured() {
  const c = getConfig();
  return Boolean(c.appid && c.mchid && c.apiV3Key && c.serialNo && c.privateKey && c.notifyUrl);
}

// 平台证书内存缓存：{ serial: {pem, cachedAt} }
let platformCertCache = {};

function buildNonce() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * 构造 v3 Authorization 头（商户私钥 SHA256-RSA 签名）
 */
function buildAuthorization(method, canonicalUrl, bodyString) {
  const cfg = getConfig();
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = buildNonce();
  const message = `${method}\n${canonicalUrl}\n${timestamp}\n${nonce}\n${bodyString}\n`;
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(message);
  const signature = sign.sign(cfg.privateKey, 'base64');
  return `WECHATPAY2-SHA256-RSA2048 mchid="${cfg.mchid}",nonce_str="${nonce}",timestamp="${timestamp}",serial_no="${cfg.serialNo}",signature="${signature}"`;
}

async function requestV3(method, path, payload) {
  const bodyString = payload ? JSON.stringify(payload) : '';
  const authorization = buildAuthorization(method, path, bodyString);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  let response;
  let json;
  try {
    response = await fetch(BASE + path, {
      method,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Accept: 'application/json',
        Authorization: authorization,
        'User-Agent': USER_AGENT
      },
      body: bodyString || undefined
    });
    json = await response.json();
  } catch (error) {
    const msg = error && error.name === 'AbortError' ? '微信支付请求超时' : '微信支付网络异常：' + (error.message || '');
    throw new Error(msg);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const msg = json && json.message ? json.message : `微信支付接口异常（HTTP ${response.status}）`;
    const err = new Error(msg);
    err.code = json && json.code;
    err.detail = json && json.detail;
    throw err;
  }
  return json;
}

/** AES-256-GCM 解密（平台证书 / 回调资源通用） */
function aesGcmDecrypt(ciphertextBase64, associatedData, nonce, key) {
  const ciphertext = Buffer.from(ciphertextBase64, 'base64');
  const authTag = ciphertext.subarray(ciphertext.length - 16);
  const data = ciphertext.subarray(0, ciphertext.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key, 'utf8'), Buffer.from(nonce, 'utf8'));
  decipher.setAuthTag(authTag);
  if (associatedData) decipher.setAAD(Buffer.from(associatedData, 'utf8'));
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * 下载并缓存微信支付平台证书
 * GET /v3/certificates 返回的证书内容用 APIv3 密钥 AES-GCM 加密
 */
async function refreshPlatformCerts() {
  const cfg = getConfig();
  const json = await requestV3('GET', '/v3/certificates');
  const next = {};
  for (const item of json.data || []) {
    const enc = item.encrypt_certificate;
    const pem = aesGcmDecrypt(enc.ciphertext, enc.associated_data, enc.nonce, cfg.apiV3Key);
    next[item.serial_no] = { pem, cachedAt: Date.now() };
  }
  platformCertCache = next;
  return next;
}

async function getPlatformCert(serial) {
  const hit = platformCertCache[serial];
  if (hit && Date.now() - hit.cachedAt < CERT_CACHE_TTL_MS) return hit.pem;
  const fresh = await refreshPlatformCerts();
  if (fresh[serial]) return fresh[serial].pem;
  throw new Error(`微信支付平台证书不存在：${serial}`);
}

/**
 * 小程序 JSAPI 下单
 * @returns {Promise<{prepayId:string, paymentParams:object}>}
 */
async function createJsapiOrder({ outTradeNo, description, amountFen, openid, attach, notifyUrl }) {
  const cfg = getConfig();
  const payload = {
    appid: cfg.appid,
    mchid: cfg.mchid,
    description: description || '汇援充电救援服务',
    out_trade_no: outTradeNo,
    time_expire: new Date(Date.now() + 30 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, '+00:00'),
    notify_url: notifyUrl || cfg.notifyUrl,
    attach: attach || '',
    support_fapiao: false,
    amount: { total: Math.round(amountFen), currency: 'CNY' },
    payer: { openid }
  };
  const json = await requestV3('POST', '/v3/pay/transactions/jsapi', payload);
  const prepayId = json.prepay_id;
  if (!prepayId) throw new Error('微信支付未返回 prepay_id');

  // 调起小程序支付的签名串：appId\ntimeStamp\nnonceStr\npackage\n
  const timeStamp = String(Math.floor(Date.now() / 1000));
  const nonceStr = buildNonce();
  const pkg = `prepay_id=${prepayId}`;
  const paySign = crypto.createSign('RSA-SHA256')
    .update(`${cfg.appid}\n${timeStamp}\n${nonceStr}\n${pkg}\n`)
    .sign(cfg.privateKey, 'base64');
  return {
    prepayId,
    paymentParams: {
      appId: cfg.appid,
      timeStamp,
      nonceStr,
      package: pkg,
      signType: 'RSA',
      paySign
    }
  };
}

/**
 * 解析并验证支付结果通知
 * @param {object} headers 原始响应头（Wechatpay-* 字段，小写或原始大小写均可）
 * @param {Buffer} rawBody 原始请求体 Buffer（验签必须用原文）
 * @returns {Promise<object>} 解密后的通知资源 JSON
 */
async function parseNotify(headers, rawBody) {
  const get = (name) => {
    const found = Object.keys(headers).find(k => k.toLowerCase() === name.toLowerCase());
    return found ? headers[found] : '';
  };
  const timestamp = get('Wechatpay-Timestamp');
  const nonce = get('Wechatpay-Nonce');
  const serial = get('Wechatpay-Serial');
  const signature = get('Wechatpay-Signature');
  if (!timestamp || !nonce || !serial || !signature) throw new Error('回调缺少微信支付签名头');

  // 时间窗校验：超过 5 分钟视为重放
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
    throw new Error('回调时间戳超出允许窗口，可能为重放请求');
  }

  const pem = await getPlatformCert(serial);
  const verify = crypto.createVerify('RSA-SHA256');
  verify.update(`${timestamp}\n${nonce}\n${rawBody.toString('utf8')}\n`);
  const valid = verify.verify(pem, signature, 'base64');
  if (!valid) throw new Error('微信支付回调签名验证失败');

  const envelope = JSON.parse(rawBody.toString('utf8'));
  const resource = envelope.resource || {};
  const plain = aesGcmDecrypt(resource.ciphertext, resource.associated_data, resource.nonce, getConfig().apiV3Key);
  return JSON.parse(plain);
}

/**
 * 按商户订单号查询支付结果（回调延迟/丢失时前端主动对账用）
 */
async function queryOrderByOutTradeNo(outTradeNo) {
  const cfg = getConfig();
  const path = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}?mchid=${cfg.mchid}`;
  return requestV3('GET', path);
}

/**
 * 申请退款
 * @returns {Promise<object>} 微信退款响应（status: SUCCESS/PROCESSING/CLOSED/ABNORMAL）
 */
async function refund({ outTradeNo, outRefundNo, reason, totalFen, refundFen }) {
  const cfg = getConfig();
  const payload = {
    out_trade_no: outTradeNo,
    out_refund_no: outRefundNo,
    reason: reason || '用户取消订单，退还押金',
    amount: {
      refund: Math.round(refundFen),
      total: Math.round(totalFen),
      currency: 'CNY'
    }
  };
  if (cfg.refundNotifyUrl) payload.notify_url = cfg.refundNotifyUrl;
  return requestV3('POST', '/v3/refund/domestic/refunds', payload);
}

module.exports = {
  getConfig,
  isConfigured,
  createJsapiOrder,
  parseNotify,
  queryOrderByOutTradeNo,
  refund,
  refreshPlatformCerts,
  aesGcmDecrypt
};
