/**
 * 用户营销积分与每日签到
 * 注意：本模块的「积分」是营销货币（签到获得、支付抵扣），
 * 与 helpers.js 中 0-100 的「信用积分 credit_scores」是两套独立体系，不可混用。
 *
 * 数据模型：
 *  - point_accounts  积分账户（每用户一行）
 *  - point_records   积分变动流水（sign/sign_bonus/order_deduct/refund/admin_adjust）
 *  - sign_records    每日签到记录（用户+自然日唯一）
 *
 * 全部规则（开关、基础分、里程碑、汇率、抵扣比例上限）均来自 system_config，后台可控。
 */

const db = require('../db');
const time = require('./time');

const DEFAULT_TIER_RULES = [
  { day: 7, bonus: 30, name: '连续签到7天' },
  { day: 14, bonus: 80, name: '连续签到14天' }
];

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;

function isPointsEnabled() {
  return String(db.getConfig('points_enabled', '1')) === '1';
}

function isDeductEnabled() {
  return String(db.getConfig('points_deduct_enabled', '1')) === '1';
}

/** 读取并校验签到规则（后台 JSON 被写坏时回退默认，保证签到不崩） */
function getSignRules() {
  const basePoints = Math.max(0, parseInt(db.getConfig('sign_base_points', '5'), 10) || 0);
  let tiers = DEFAULT_TIER_RULES;
  const raw = db.getConfig('sign_tier_rules', '');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const valid = parsed
          .map(item => ({
            day: Math.max(1, parseInt(item.day, 10) || 0),
            bonus: Math.max(0, parseInt(item.bonus, 10) || 0),
            name: String(item.name || `连续签到${item.day}天`)
          }))
          .filter(item => item.day > 0)
          .sort((a, b) => a.day - b.day);
        if (valid.length > 0) tiers = valid;
      }
    } catch (e) {
      console.error('[points] sign_tier_rules 配置解析失败，使用默认规则:', e.message);
    }
  }
  return { basePoints, tiers };
}

/** 积分抵扣汇率：多少积分抵 1 元 */
function getPointsRate() {
  return Math.max(1, parseInt(db.getConfig('points_rate', '100'), 10) || 100);
}

/** 单笔订单积分最高抵扣比例（0-1） */
function getMaxDeductRatio() {
  const ratio = parseFloat(db.getConfig('points_max_deduct_ratio', '0.3'));
  if (!Number.isFinite(ratio)) return 0.3;
  return Math.max(0, Math.min(1, ratio));
}

/** 取得积分账户（不存在则创建） */
function getOrCreateAccount(userId) {
  let account = (db.data.point_accounts || []).find(a => Number(a.user_id) === Number(userId));
  if (!account) {
    account = {
      id: db.nextId('point_accounts'),
      user_id: Number(userId),
      balance: 0,
      total_earned: 0,
      total_used: 0,
      sign_continuous_days: 0,
      sign_last_date: '',
      created_at: db.now(),
      updated_at: db.now()
    };
    db.data.point_accounts.push(account);
    db.save();
  }
  return account;
}

/** 取得账户（不创建，没有时返回 null） */
function getAccount(userId) {
  return (db.data.point_accounts || []).find(a => Number(a.user_id) === Number(userId)) || null;
}

function getPointsBalance(userId) {
  const account = getAccount(userId);
  return account ? Number(account.balance || 0) : 0;
}

/** 写一条积分流水并更新账户余额（amount 正数=获得，负数=消耗） */
function writeRecord(userId, changeType, amount, remark, relatedOrderId) {
  const account = getOrCreateAccount(userId);
  const delta = parseInt(amount, 10) || 0;
  const balanceAfter = Math.max(0, (Number(account.balance) || 0) + delta);
  const record = {
    id: db.nextId('point_records'),
    user_id: Number(userId),
    change_type: changeType,
    change_amount: delta,
    balance_after: balanceAfter,
    related_order_id: relatedOrderId || null,
    remark: remark || '',
    created_at: db.now()
  };
  account.balance = balanceAfter;
  if (delta >= 0) {
    account.total_earned = (Number(account.total_earned) || 0) + delta;
  } else {
    account.total_used = (Number(account.total_used) || 0) + Math.abs(delta);
  }
  account.updated_at = db.now();
  db.data.point_records.push(record);
  db.save();
  return record;
}

function earnPoints(userId, amount, changeType, remark, relatedOrderId) {
  const value = Math.max(0, parseInt(amount, 10) || 0);
  if (value <= 0) return null;
  return writeRecord(userId, changeType || 'admin_adjust', value, remark, relatedOrderId);
}

/** 消耗积分，余额不足返回 {ok:false} */
function spendPoints(userId, amount, remark, relatedOrderId) {
  const value = Math.max(0, parseInt(amount, 10) || 0);
  if (value <= 0) return { ok: false, message: '抵扣积分必须大于0' };
  const balance = getPointsBalance(userId);
  if (balance < value) return { ok: false, message: `积分余额不足（当前${balance}，需${value}）` };
  const record = writeRecord(userId, 'order_deduct', -value, remark, relatedOrderId);
  return { ok: true, record };
}

/** 退款/取消时返还积分 */
function refundPoints(userId, amount, remark, relatedOrderId) {
  const value = Math.max(0, parseInt(amount, 10) || 0);
  if (value <= 0) return null;
  return writeRecord(userId, 'refund', value, remark, relatedOrderId);
}

/**
 * 每日签到（幂等：同一天重复调用返回 ALREADY_SIGNED，不重复发分）
 * 连续性按北京时间自然日计算：昨天签过则连续天数+1，否则重置为 1
 */
function signToday(userId) {
  if (!isPointsEnabled()) return { ok: false, code: 'DISABLED', message: '签到活动未开启' };

  const account = getOrCreateAccount(userId);
  const today = time.dateKey();
  if (account.sign_last_date === today) {
    return {
      ok: false,
      code: 'ALREADY_SIGNED',
      message: '今日已签到，明天再来吧',
      continuousDays: Number(account.sign_continuous_days || 0),
      balance: Number(account.balance || 0)
    };
  }
  // 双重保险：签到表当日记录已存在也拒绝
  const existed = (db.data.sign_records || []).some(
    r => Number(r.user_id) === Number(userId) && r.sign_date === today
  );
  if (existed) {
    account.sign_last_date = today;
    db.save();
    return {
      ok: false,
      code: 'ALREADY_SIGNED',
      message: '今日已签到，明天再来吧',
      continuousDays: Number(account.sign_continuous_days || 0),
      balance: Number(account.balance || 0)
    };
  }

  const yesterday = time.dateKey(Date.now() - 24 * 60 * 60 * 1000);
  const continuousDays = account.sign_last_date === yesterday
    ? (Number(account.sign_continuous_days) || 0) + 1
    : 1;

  const rules = getSignRules();
  const basePoints = rules.basePoints;
  const tier = rules.tiers.find(t => Number(t.day) === Number(continuousDays)) || null;
  const bonusPoints = tier ? Number(tier.bonus || 0) : 0;
  const totalPoints = basePoints + bonusPoints;

  const signRecord = {
    id: db.nextId('sign_records'),
    user_id: Number(userId),
    sign_date: today,
    continuous_days: continuousDays,
    base_points: basePoints,
    bonus_points: bonusPoints,
    total_points: totalPoints,
    created_at: db.now()
  };
  db.data.sign_records.push(signRecord);

  account.sign_continuous_days = continuousDays;
  account.sign_last_date = today;
  account.updated_at = db.now();

  // 流水：基础奖励与里程碑奖励分开记，便于后台/明细区分
  if (basePoints > 0) {
    writeRecord(userId, 'sign', basePoints, `每日签到第${continuousDays}天`, null);
  }
  if (bonusPoints > 0) {
    writeRecord(userId, 'sign_bonus', bonusPoints, `${tier.name || '连续签到里程碑'}奖励`, null);
  }
  db.save();

  return {
    ok: true,
    signDate: today,
    continuousDays,
    basePoints,
    bonusPoints,
    totalPoints,
    tier: tier ? { day: tier.day, bonus: tier.bonus, name: tier.name } : null,
    balance: Number(account.balance || 0)
  };
}

/** 签到页/我的页所需的完整状态 */
function getSignInfo(userId) {
  const account = getAccount(userId);
  const rules = getSignRules();
  const today = time.dateKey();
  const yesterday = time.dateKey(Date.now() - 24 * 60 * 60 * 1000);
  const continuousDays = account ? Number(account.sign_continuous_days || 0) : 0;
  const signedToday = Boolean(account && account.sign_last_date === today);
  // 明天/今日签到将到达的连续天数（用于预告奖励）
  const previewDays = signedToday
    ? continuousDays
    : (account && account.sign_last_date === yesterday ? continuousDays + 1 : 1);
  const previewTier = rules.tiers.find(t => Number(t.day) === Number(previewDays)) || null;

  const recentRecords = (db.data.sign_records || [])
    .filter(r => Number(r.user_id) === Number(userId))
    .sort((a, b) => b.id - a.id)
    .slice(0, 14);

  // 下一个未达成的里程碑
  const nextTier = rules.tiers.find(t => Number(t.day) > continuousDays) || null;

  return {
    enabled: isPointsEnabled(),
    deductEnabled: isDeductEnabled(),
    todaySigned: signedToday,
    today,
    continuousDays,
    balance: account ? Number(account.balance || 0) : 0,
    totalEarned: account ? Number(account.total_earned || 0) : 0,
    rate: getPointsRate(),
    maxDeductRatio: getMaxDeductRatio(),
    rules: {
      basePoints: rules.basePoints,
      tiers: rules.tiers
    },
    preview: {
      continuousDays: previewDays,
      basePoints: rules.basePoints,
      bonusPoints: previewTier ? Number(previewTier.bonus || 0) : 0,
      totalPoints: rules.basePoints + (previewTier ? Number(previewTier.bonus || 0) : 0),
      tier: previewTier
    },
    nextTier,
    recentRecords
  };
}

/**
 * 积分抵扣试算（服务端为唯一计价权威，前端仅做展示）
 * @param amount 订单应收基数（尾款口径：总价-押金-服务卡抵扣后的剩余金额）
 * @param usePoints 拟使用积分（可选，不传则返回最大可抵扣方案）
 */
function quoteDeduction(userId, amount, usePoints) {
  const enabled = isDeductEnabled();
  const rate = getPointsRate();
  const ratio = getMaxDeductRatio();
  const balance = getPointsBalance(userId);
  const baseAmount = Math.max(0, round2(amount));
  // 比例上限按订单金额（传入基数）计算
  const maxDeductAmount = round2(baseAmount * ratio);
  const maxUsableByRatio = Math.floor(maxDeductAmount * rate);
  const maxUsableByBalance = Math.floor(balance);
  const maxUsablePoints = Math.min(maxUsableByRatio, maxUsableByBalance);

  let points = usePoints === undefined || usePoints === null
    ? maxUsablePoints
    : Math.max(0, Math.min(parseInt(usePoints, 10) || 0, maxUsablePoints));
  // 不能出现抵扣金额超过应收的情况（汇率取整保护）
  const maxUsableByAmount = Math.floor(baseAmount * rate);
  points = Math.min(points, maxUsableByAmount);

  const deductAmount = round2(points / rate);
  return {
    enabled,
    balance,
    rate,
    ratio,
    baseAmount,
    maxDeductAmount,
    maxUsablePoints,
    usePoints: points,
    deductAmount,
    payableAmount: round2(baseAmount - deductAmount)
  };
}

/** 管理员手动调整积分（正数补发/负数扣回） */
function adminAdjust(userId, amount, remark, adminName) {
  const delta = parseInt(amount, 10) || 0;
  if (!userId || delta === 0) return { ok: false, message: '用户与调整分值必填且不能为0' };
  const user = (db.data.users || []).find(u => Number(u.id) === Number(userId));
  if (!user) return { ok: false, message: '用户不存在' };
  const record = writeRecord(
    userId,
    'admin_adjust',
    delta,
    `[管理员${adminName || 'admin'}手动调整] ${remark || ''}`.trim(),
    null
  );
  return { ok: true, record, balance: record.balance_after };
}

/** 后台运营总览 */
function getAdminOverview() {
  const accounts = db.data.point_accounts || [];
  const today = time.dateKey();
  const todaySignCount = (db.data.sign_records || []).filter(r => r.sign_date === today).length;
  const totalBalance = accounts.reduce((sum, a) => sum + (Number(a.balance) || 0), 0);
  const totalEarned = accounts.reduce((sum, a) => sum + (Number(a.total_earned) || 0), 0);
  const totalUsed = accounts.reduce((sum, a) => sum + (Number(a.total_used) || 0), 0);
  return {
    accountCount: accounts.length,
    todaySignCount,
    totalBalance,
    totalEarned,
    totalUsed,
    rate: getPointsRate(),
    deductEnabled: isDeductEnabled(),
    signEnabled: isPointsEnabled()
  };
}

module.exports = {
  isPointsEnabled,
  isDeductEnabled,
  getSignRules,
  getPointsRate,
  getMaxDeductRatio,
  getOrCreateAccount,
  getAccount,
  getPointsBalance,
  earnPoints,
  spendPoints,
  refundPoints,
  signToday,
  getSignInfo,
  quoteDeduction,
  adminAdjust,
  getAdminOverview,
  round2
};
