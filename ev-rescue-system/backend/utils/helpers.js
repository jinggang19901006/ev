/**
 * 通用业务辅助工具
 * - 信用积分：初始100分，按时支付加分，逃单/差评扣分
 * - 短信验证码：dev模式固定1234，prod模式可接阿里云
 * - 微信code换openid：生产模式调微信官方jscode2session，MVP模式按code生成稳定openid
 * - 服务卡核销：校验可用次数、余额、绑定关系，写入card_usages
 * - 押金计算：根据订单total_price + 系统KV算押金金额
 */

const crypto = require('crypto');
const db = require('../db');
const time = require('./time');
const smsProvider = require('./sms');

// ===========================================================
// 1. 信用积分
// ===========================================================
/**
 * 取得用户当前信用积分（从credit_scores流水取最近一条的balance_after；
 * 没有流水返回默认100）
 */
function getCreditScore(userId) {
  const list = (db.data.credit_scores || []).filter(c => c.user_id === userId).sort((a, b) => b.id - a.id);
  return list[0] ? (list[0].balance_after ?? 100) : 100;
}

/**
 * 增加一条信用积分变更流水（返回新余额）
 */
function changeCreditScore(userId, amount, reason) {
  const prev = getCreditScore(userId);
  const newScore = Math.max(0, Math.min(100, prev + (parseInt(amount, 10) || 0)));
  const row = {
    id: db.nextId('credit_scores'),
    user_id: userId,
    score: prev,
    change_amount: parseInt(amount, 10) || 0,
    balance_after: newScore,
    change_reason: reason || '',
    created_at: db.now()
  };
  (db.data.credit_scores = db.data.credit_scores || []).push(row);
  db.save();
  return { previous: prev, delta: amount, current: newScore };
}

/**
 * 下单前信用校验：信用分太低 or 有超期未支付 → 拒绝下单
 * 返回 { ok:boolean, reason:string, score:number }
 */
function canUserPlaceOrder(userId) {
  const score = getCreditScore(userId);
  const min = parseInt(db.getConfig('credit_min_to_order', '60'), 10) || 60;
  if (score < min) return { ok: false, reason: `您的信用积分${score}低于${min}，请联系客服恢复后再下单`, score };
  const unpaidCount = (db.data.orders || []).filter(
    o => o.user_id === userId && o.status === 'completed' && o.payment_status !== 'paid'
  ).length;
  if (unpaidCount > 0) return { ok: false, reason: `您有${unpaidCount}笔已完成的订单未支付，请先支付后再下单`, score };
  return { ok: true, score };
}

// ===========================================================
// 2. 短信验证码
// ===========================================================
/**
 * 当前短信模式：环境变量 SMS_MODE 优先（云托管部署用），否则读后台 KV sms_mode
 * dev = 固定验证码 1234（本地/联调）；prod = 腾讯云短信真实下发
 */
function getSmsMode() {
  const fromEnv = String(process.env.SMS_MODE || '').trim().toLowerCase();
  if (fromEnv === 'dev' || fromEnv === 'prod') return fromEnv;
  return db.getConfig('sms_mode', 'dev') === 'prod' ? 'prod' : 'dev';
}

/**
 * 发送频控：同手机号+场景的重发间隔（秒）与单手机号每日上限
 * 返回错误消息字符串，通过则返回 null
 */
function checkSmsRateLimit(phone, scene) {
  const resendSeconds = Math.max(0, parseInt(db.getConfig('sms_resend_seconds', '60'), 10) || 60);
  const dailyLimit = Math.max(1, parseInt(db.getConfig('sms_daily_limit', '10'), 10) || 10);
  const list = (db.data.sms_captchas || []).filter(c => c.phone === phone);
  if (list.length) {
    const latest = list.sort((a, b) => b.id - a.id)[0];
    const latestMs = time.parse(latest.created_at).getTime();
    const elapsedSec = Math.floor((Date.now() - latestMs) / 1000);
    if (elapsedSec < resendSeconds) {
      return `发送过于频繁，请${resendSeconds - elapsedSec}秒后再试`;
    }
  }
  const todayKey = time.dateKey();
  const todayCount = list.filter(c => String(c.created_at || '').slice(0, 10) === todayKey).length;
  if (todayCount >= dailyLimit) {
    return `今日验证码发送次数已达上限（${dailyLimit}次），请明日再试或联系客服`;
  }
  return null;
}

/**
 * 生成验证码并发送
 * dev 模式：固定 1234 直接落库，不调短信通道
 * prod 模式：生成 6 位随机码，调腾讯云短信，通道成功后才落库
 */
async function sendSmsCaptcha(phone, scene = 'login') {
  if (!/^1[3-9]\d{9}$/.test(phone)) return { ok: false, message: '手机号格式不正确' };
  const mode = getSmsMode();

  const limitError = checkSmsRateLimit(phone, scene);
  if (limitError) return { ok: false, message: limitError };

  // 清理同手机号+场景旧验证码
  db.data.sms_captchas = (db.data.sms_captchas || []).filter(
    c => !(c.phone === phone && c.scene === scene)
  );

  if (mode === 'dev') {
    const code = '1234';
    const expiredAt = time.after(5 * 60 * 1000);
    db.data.sms_captchas.push({
      id: db.nextId('sms_captchas'),
      phone, scene, code, expired_at: expiredAt,
      used: 0, used_at: null,
      created_at: db.now()
    });
    db.save();
    return {
      ok: true,
      mode,
      message: '开发模式：验证码固定为1234（5分钟内有效）',
      devCode: code
    };
  }

  // prod：真实短信通道。先调通道，成功后再落库，避免生成无法送达的验证码
  const code = String(Math.floor(100000 + Math.random() * 900000));
  if (!smsProvider.isConfigured()) {
    return { ok: false, message: '短信通道尚未配置，请联系管理员补齐腾讯云短信环境变量' };
  }
  let sent;
  try {
    sent = await smsProvider.sendVerifyCode(phone, code, scene);
  } catch (e) {
    return { ok: false, message: e.message || '短信发送失败，请稍后重试' };
  }
  if (!sent.ok) return { ok: false, message: sent.message };

  const expiredAt = time.after(5 * 60 * 1000);
  db.data.sms_captchas.push({
    id: db.nextId('sms_captchas'),
    phone, scene, code, expired_at: expiredAt,
    used: 0, used_at: null,
    serial_no: sent.serialNo || null,
    created_at: db.now()
  });
  db.save();
  return {
    ok: true,
    mode,
    message: `验证码已发送至${phone.replace(/(\d{3})\d{4}(\d{4})/, '$1****$2')}，5分钟内有效`
  };
}

function verifySmsCaptcha(phone, code, scene = 'login') {
  const mode = getSmsMode();
  // 1) 严格匹配：同手机号 + 同 scene
  let list = (db.data.sms_captchas || []).filter(c => c.phone === phone && c.scene === scene);
  // 2) dev 模式兜底：严格匹配不到就放宽 scene（防止前端传错别名 scene 导致固定 1234 验证码也"请先获取验证码"）
  if (!list.length && mode === 'dev' && String(code) === '1234') {
    list = (db.data.sms_captchas || []).filter(c => c.phone === phone);
  }
  if (!list.length) return { ok: false, message: '请先获取验证码' };
  const captcha = list.sort((a, b) => b.id - a.id)[0];
  if (captcha.used) return { ok: false, message: '验证码已使用' };
  if (time.parse(captcha.expired_at).getTime() < Date.now()) return { ok: false, message: '验证码已过期' };
  if (captcha.code !== String(code)) return { ok: false, message: '验证码错误' };
  captcha.used = 1;
  captcha.used_at = db.now();
  db.save();
  return { ok: true };
}

// ===========================================================
// 3. 微信 code -> openid + session_key
// ===========================================================
async function wxCode2Session(code) {
  const appid = db.getConfig('wx_appid', '');
  const secret = db.getConfig('wx_appsecret', '');
  if (!appid || !secret) {
    // 生产环境禁止静默生成 mock openid，必须明确报错（硬约束：不做 mock 降级）
    if (getSmsMode() !== 'dev') {
      return { error: 'AppID/AppSecret 未配置，微信登录不可用' };
    }
    // 仅 dev 联调：没有配置时生成稳定 openid（基于code hash），保证同一设备code不登录也能稳定
    const hash = crypto.createHash('md5').update('mock-wx-' + (code || 'default-mock')).digest('hex');
    return { openid: 'mock_' + hash.substring(0, 20), session_key: 'mock_sk_' + hash.substring(0, 16), unionid: null, mock: true };
  }
  // 生产：真实请求微信服务器
  const url = `https://api.weixin.qq.com/sns/jscode2session?appid=${appid}&secret=${secret}&js_code=${code}&grant_type=authorization_code`;
  try {
    const res = await (require('node-fetch') || global.fetch)(url);
    const json = await res.json();
    if (!json.openid) return { error: json.errmsg || '微信登录失败' };
    return json;
  } catch (e) {
    return { error: await describeFetchError('api.weixin.qq.com', e) };
  }
}

// ===========================================================
// 3.5 微信 access_token（进程内缓存）+ getPhoneNumber 手机号换取
// ===========================================================
// access_token 有效期 7200s，提前 5 分钟刷新；多实例部署时各自缓存，调用量极低可接受
let wxAccessTokenCache = { token: '', expireAt: 0 };

/**
 * 把外网调用失败展开成可诊断的字符串：fetch failed 时 undici 把真实原因挂在 cause 上
 * 同时附带 DNS 解析结果，用于区分「证书不信任 / 无公网出口 / DNS 失败」
 */
async function describeFetchError(hostname, e) {
  const cause = e && e.cause ? e.cause : {};
  const parts = [
    e && e.name ? e.name : 'Error',
    e && e.message ? e.message : String(e),
    cause.code ? 'cause=' + cause.code : '',
    cause.message ? 'causeMsg=' + cause.message : ''
  ].filter(Boolean);
  try {
    const dns = require('dns').promises;
    const addrs = await dns.resolve4(hostname);
    parts.push('dns=' + addrs.join(','));
  } catch (d) {
    parts.push('dnsFail=' + (d.code || d.message));
  }
  // 云托管「开放接口服务」开启时会向容器注入自签证书，文件存在与否是开关状态的直接证据
  try {
    require('fs').accessSync('/app/cert/certificate.crt');
    parts.push('openapiCert=present');
  } catch (c) {
    parts.push('openapiCert=absent');
  }
  return parts.join(' | ');
}

async function getWxAccessToken() {
  const appid = db.getConfig('wx_appid', '');
  const secret = db.getConfig('wx_appsecret', '');
  if (!appid || !secret) return { error: '微信小程序 AppID/AppSecret 未配置' };
  const now = Date.now();
  if (wxAccessTokenCache.token && wxAccessTokenCache.expireAt - now > 300000) {
    return { access_token: wxAccessTokenCache.token };
  }
  try {
    const url = `https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(appid)}&secret=${encodeURIComponent(secret)}`;
    const res = await fetch(url);
    const json = await res.json();
    if (!json.access_token) return { error: json.errmsg || '获取微信 access_token 失败' };
    wxAccessTokenCache = { token: json.access_token, expireAt: now + (json.expires_in || 7200) * 1000 };
    return { access_token: json.access_token };
  } catch (e) {
    return { error: await describeFetchError('api.weixin.qq.com', e) };
  }
}

/**
 * 小程序 getPhoneNumber 按钮回调 code 换手机号
 * 文档：POST /wxa/business/getuserphonenumber
 * 返回 { phone, purePhone, countryCode } 或 { error }
 */
async function getWxPhoneNumber(phoneCode) {
  if (!phoneCode) return { error: '缺少微信手机号授权码' };
  const tok = await getWxAccessToken();
  if (tok.error) return { error: tok.error };
  try {
    const res = await fetch(
      `https://api.weixin.qq.com/wxa/business/getuserphonenumber?access_token=${encodeURIComponent(tok.access_token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: phoneCode })
      }
    );
    const json = await res.json();
    if (json.errcode !== 0 || !json.phone_info) {
      return { error: json.errmsg || `微信手机号获取失败(errcode=${json.errcode})` };
    }
    const info = json.phone_info;
    return {
      phone: info.purePhoneNumber || info.phoneNumber,
      purePhone: info.purePhoneNumber || info.phoneNumber,
      countryCode: info.countryCode || 86
    };
  } catch (e) {
    return { error: await describeFetchError('api.weixin.qq.com', e) };
  }
}

// ===========================================================
// 4. 服务卡 校验与核销
// ===========================================================
/**
 * 判断某张服务卡对订单是否可用
 * - 必须已绑定当前用户(user_id)
 * - 状态 in (unused/active) && used_count < total_uses
 * - 车型匹配（卡vehicle_type=* 则通吃，否则一致）
 */
function canUseCard(card, order, userId) {
  if (!card) return { ok: false, reason: '服务卡不存在' };
  if (card.user_id && Number(card.user_id) !== Number(userId)) return { ok: false, reason: '该服务卡不属于您' };
  if (!['unused', 'active'].includes(card.status)) return { ok: false, reason: '服务卡状态不可用' };
  if ((card.used_count || 0) >= (card.total_uses || 1)) return { ok: false, reason: '服务卡已用完' };
  if (card.vehicle_type && card.vehicle_type !== '*' && card.vehicle_type !== order.vehicle_type) return { ok: false, reason: '服务卡车型与当前订单不符' };
  // 过期时间（本地时区安全解析）
  if (card.expired_at && time.parse(card.expired_at).getTime() < Date.now()) return { ok: false, reason: '服务卡已过期' };
  return { ok: true };
}

/**
 * 核销服务卡（支付尾款时调用）
 * 可抵扣 = min(卡剩余价值(price * 剩余次数/总次数), 应付尾款)
 * 返回 { ok, amount_discounted, new_used_count, new_status }
 */
function redeemCard(cardId, order, userId) {
  const card = (db.data.service_cards || []).find(c => c.id === cardId);
  const chk = canUseCard(card, order, userId);
  if (!chk.ok) return { ok: false, message: chk.reason };
  const usesLeft = (card.total_uses || 1) - (card.used_count || 0);
  const valuePerUse = (card.price || 0) / (card.total_uses || 1);
  const discount = Math.min(+(valuePerUse * usesLeft).toFixed(2), +(order.total_price || 0).toFixed(2));
  card.used_count = (card.used_count || 0) + 1;
  card.status = card.used_count >= (card.total_uses || 1) ? 'used' : 'active';
  // 写使用记录
  const usage = {
    id: db.nextId('card_usages'),
    card_id: card.id,
    card_no: card.card_no,
    user_id: userId,
    order_id: order.id,
    order_no: order.order_no,
    used_amount: discount,
    vehicle_type: order.vehicle_type,
    used_at: db.now()
  };
  (db.data.card_usages = db.data.card_usages || []).push(usage);
  db.save();
  return {
    ok: true,
    card_discount_amount: discount,
    used_count: card.used_count,
    left_count: usesLeft - 1,
    new_status: card.status
  };
}

/**
 * 为用户分配一张服务卡（后台下发/用户购买）
 */
function allocateCardToUser(cardId, userId, adminId, remark) {
  const card = (db.data.service_cards || []).find(c => c.id === cardId);
  if (!card) return { ok: false, message: '服务卡不存在' };
  if (card.user_id) return { ok: false, message: '该服务卡已绑定其他用户' };
  card.user_id = userId;
  card.allocated_at = db.now();
  card.allocated_by = adminId || null;
  card.remark = remark || card.remark || '';
  card.status = 'active';
  const alloc = {
    id: db.nextId('card_allocations'),
    card_id: card.id, card_no: card.card_no,
    from_user_id: adminId ? null : null, // 预留：用户间转赠
    to_user_id: userId,
    allocated_by: adminId || null,
    remark: remark || '',
    created_at: db.now()
  };
  (db.data.card_allocations = db.data.card_allocations || []).push(alloc);
  db.save();
  return { ok: true, allocation_id: alloc.id, card_id: card.id, card_no: card.card_no, to_user_id: userId };
}

// ===========================================================
// 5. 押金/尾款 金额计算
// ===========================================================
function calcDeposit(totalPrice) {
  const ratio = parseFloat(db.getConfig('deposit_ratio', '0.3')) || 0;
  const min = parseFloat(db.getConfig('deposit_min_amount', '50')) || 0;
  const raw = +(totalPrice * ratio).toFixed(2);
  return { deposit: Math.max(min, raw), ratio, min };
}

module.exports = {
  getSmsMode,
  getCreditScore, changeCreditScore, canUserPlaceOrder,
  sendSmsCaptcha, verifySmsCaptcha,
  wxCode2Session, getWxAccessToken, getWxPhoneNumber,
  canUseCard, redeemCard, allocateCardToUser,
  calcDeposit,
  nowStr: time.format, formatLocalStr: time.format, parseLocalStr: time.parse
};
