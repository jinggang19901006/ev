/**
 * 签到积分 + 电量计价 集成测试
 * 覆盖：
 *  单元层（进程内）：calculatePrice 电量费、签到连续性/里程碑/幂等、抵扣三重上限、坏配置回退
 *  接口层（spawn server）：签到 API、管理员调整/总览、抵扣试算、尾款积分抵扣、退款返还、
 *                        司机完单录电量重算总价、后台定价电量字段、配置校验
 * 运行：npm run test:points
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const jwt = require('jsonwebtoken');

const dbFile = path.join(os.tmpdir(), `ev-points-${process.pid}.json`);
const port = 31993;
const baseUrl = `http://127.0.0.1:${port}/api`;
process.env.RESCUE_DB_FILE = dbFile;

const db = require('../db');
const pricing = require('../utils/pricing');
const points = require('../utils/points');
const time = require('../utils/time');

let failures = 0;
function check(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r.then(() => console.log(`  ✓ ${name}`)).catch(e => {
        failures += 1;
        console.error(`  ✗ ${name}: ${e.message}`);
      });
    }
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures += 1;
    console.error(`  ✗ ${name}: ${e.message}`);
  }
}
function assertRound(actual, expected, msg) {
  assert.strictEqual(Math.round(Number(actual) * 100) / 100, Math.round(Number(expected) * 100) / 100, msg);
}

/* ============================================================
 * 第一部分：进程内单元测试（server 启动前，全部写入同一个 tmp DB）
 * ============================================================ */
console.log('\n[1] 电量计价单元测试');

const p0 = pricing.calculatePrice('small', 0, time.now(), 0);
check('下单预估（无 actualKwh）：基础电量5度仅展示，超电量费为0', () => {
  assert.strictEqual(p0.baseKwh, 5);
  assert.strictEqual(p0.extraKwhPrice, 8);
  assert.strictEqual(p0.chargingKwh, 5);
  assert.strictEqual(p0.kwhFee, 0);
  assertRound(p0.totalPrice, p0.basePrice + p0.distanceFee);
});

const p1 = pricing.calculatePrice('small', 0, time.now(), 0, { actualKwh: 8 });
check('完单补电8度：超出3度 × 8元 = 24元超电量费', () => {
  assert.strictEqual(p1.extraKwh, 3);
  assert.strictEqual(p1.kwhFee, 24);
  assertRound(p1.totalPrice, p1.basePrice + 24);
});

const p2 = pricing.calculatePrice('small', 0, time.now(), 0, { actualKwh: 3 });
check('完单补电3度（未超基础电量）：不收超电量费', () => {
  assert.strictEqual(p2.extraKwh, 0);
  assert.strictEqual(p2.kwhFee, 0);
});

const p3 = pricing.calculatePrice('medium', 0, time.now(), 0, { actualKwh: 6.5 });
check('中型车补电6.5度：超1.5度 × 10元 = 15元（小数精度）', () => {
  assert.strictEqual(p3.extraKwh, 1.5);
  assert.strictEqual(p3.kwhFee, 15);
});

console.log('\n[2] 签到连续性与里程碑单元测试');

// 模拟连续签到：每次签到后把最后签到日回拨到“昨天”并清掉当日签到表记录
function backdateOneDay(userId) {
  const account = points.getAccount(userId);
  account.sign_last_date = time.dateKey(Date.now() - 24 * 60 * 60 * 1000);
  const today = time.dateKey();
  db.data.sign_records = (db.data.sign_records || []).filter(
    r => !(Number(r.user_id) === Number(userId) && r.sign_date === today)
  );
  db.save();
}

check('连续7天签到：第7天命中里程碑，当日得 5+30=35 分；第8天恢复基础5分', () => {
  const uid = 90;
  let last;
  for (let day = 1; day <= 8; day += 1) {
    if (day > 1) backdateOneDay(uid);
    last = points.signToday(uid);
    assert.strictEqual(last.ok, true, `第${day}天签到应成功`);
    assert.strictEqual(last.continuousDays, day, `连续天数应为${day}`);
    if (day === 7) {
      assert.strictEqual(last.basePoints, 5);
      assert.strictEqual(last.bonusPoints, 30);
      assert.strictEqual(last.totalPoints, 35);
      assert.strictEqual(last.tier.day, 7);
    } else {
      assert.strictEqual(last.bonusPoints, 0, `第${day}天不应有里程碑奖励`);
      assert.strictEqual(last.totalPoints, 5);
    }
  }
  // 中断：最后签到日回拨到3天前并清掉当日签到表记录，连续性重置
  const account = points.getAccount(uid);
  account.sign_last_date = time.dateKey(Date.now() - 3 * 24 * 60 * 60 * 1000);
  const todayKey = time.dateKey();
  db.data.sign_records = (db.data.sign_records || []).filter(
    r => !(Number(r.user_id) === Number(uid) && r.sign_date === todayKey)
  );
  db.save();
  const restart = points.signToday(uid);
  assert.strictEqual(restart.ok, true);
  assert.strictEqual(restart.continuousDays, 1, '断签后连续天数应重置为1');
  assert.strictEqual(restart.totalPoints, 5);
});

check('同日重复签到幂等：返回 ALREADY_SIGNED 且不重复发分', () => {
  const uid = 91;
  const first = points.signToday(uid);
  const balanceAfterFirst = first.balance;
  const second = points.signToday(uid);
  assert.strictEqual(second.ok, false);
  assert.strictEqual(second.code, 'ALREADY_SIGNED');
  assert.strictEqual(points.getPointsBalance(uid), balanceAfterFirst);
});

check('签到规则 JSON 损坏时回退默认规则，签到不崩', () => {
  const original = db.getConfig('sign_tier_rules', '');
  db.setConfig('sign_tier_rules', '{broken json');
  const rules = points.getSignRules();
  assert.ok(Array.isArray(rules.tiers) && rules.tiers.length === 2);
  assert.strictEqual(rules.tiers[0].day, 7);
  db.setConfig('sign_tier_rules', original);
});

console.log('\n[3] 积分抵扣试算单元测试（汇率/比例/余额三重上限）');

check('比例上限：100元订单最多抵30% → 3000积分抵30元，即使余额充足也被截断', () => {
  const uid = 92;
  points.earnPoints(uid, 10000, 'admin_adjust', '测试充值');
  const q = points.quoteDeduction(uid, 100);
  assert.strictEqual(q.maxDeductAmount, 30);
  assert.strictEqual(q.maxUsablePoints, 3000);
  assert.strictEqual(q.usePoints, 3000);
  assert.strictEqual(q.deductAmount, 30);
  assert.strictEqual(q.payableAmount, 70);
  // 显式传入超量积分同样被截断
  const q2 = points.quoteDeduction(uid, 100, 99999);
  assert.strictEqual(q2.usePoints, 3000);
  // 小额意向按意向执行
  const q3 = points.quoteDeduction(uid, 100, 1000);
  assert.strictEqual(q3.usePoints, 1000);
  assert.strictEqual(q3.deductAmount, 10);
  assert.strictEqual(q3.payableAmount, 90);
});

check('余额上限：余额不足时按余额抵扣', () => {
  const uid = 93;
  points.earnPoints(uid, 50, 'admin_adjust', '测试小额');
  const q = points.quoteDeduction(uid, 100);
  assert.strictEqual(q.usePoints, 50);
  assert.strictEqual(q.deductAmount, 0.5);
  assert.strictEqual(q.payableAmount, 99.5);
});

check('消耗积分余额不足返回 ok:false；关闭抵扣开关后 quote.enabled=false', () => {
  const uid = 93;
  const spend = points.spendPoints(uid, 99999, '超额扣减', null);
  assert.strictEqual(spend.ok, false);
  db.setConfig('points_deduct_enabled', '0');
  const q = points.quoteDeduction(uid, 100);
  assert.strictEqual(q.enabled, false);
  db.setConfig('points_deduct_enabled', '1');
});

/* ============================================================
 * 第二部分：接口层 E2E（spawn 独立 server 进程）
 * ============================================================ */
const now = db.now();
db.data.users.push(
  { id: 1, openid: 'e2e-user-1', phone: '13800000001', nickname: '积分测试用户甲', total_orders: 0, total_spent: 0, created_at: now },
  { id: 2, openid: 'e2e-user-2', phone: '13800000002', nickname: '零积分用户乙', total_orders: 0, total_spent: 0, created_at: now }
);
db.data.drivers.push({
  id: 1, openid: 'e2e-driver', phone: '13900000001', name: '积分测试司机',
  approved: 1, status: 'busy', rating: 5, total_orders: 0, total_earnings: 0,
  wallet_balance: 0, level_id: 1, lat: 31.47, lng: 104.74, created_at: now
});
// 充电中订单：押金已付30，基础价168+里程费12=180，电量快照 5度/8元
db.data.orders.push({
  id: 1, order_no: 'EV_POINTS_E2E', user_id: 1, driver_id: 1, vehicle_type: 'small',
  pickup_address: '集成测试地址', status: 'charging', payment_status: 'deposit_paid',
  deposit_status: 'paid', deposit_amount: 30,
  total_price: 180, base_price: 168, distance_fee: 12, extra_fee: 0,
  base_kwh: 5, extra_kwh_price: 8, charging_kwh: 5, kwh_fee: 0,
  point_used: 0, point_discount_amount: 0,
  settlement_status: 'unsettled', created_at: now
});
db.data.payment_records.push({
  id: 1, transaction_id: 'TXN_DEPOSIT_SEED', order_id: 1, user_id: 1, driver_id: 1,
  biz_type: 'deposit', pay_type: 'mock', pay_channel: 'mnp', amount: 30, status: 'paid',
  third_party_no: 'MOCK_SEED', refund_amount: 0, refund_at: null,
  remark: '种子押金支付记录', raw_callback: null, created_at: now, paid_at: now
});
// 让自增 ID 从种子最大值之后开始
for (const [table, rows] of Object.entries(db.data)) {
  if (Array.isArray(rows) && db.counters[table] !== undefined) {
    db.counters[table] = rows.reduce((m, r) => Math.max(m, r.id || 0), 0);
  }
}
db.save();

const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
  env: { ...process.env, PORT: String(port), RESCUE_DB_FILE: dbFile },
  stdio: ['ignore', 'pipe', 'pipe']
});
let serverError = '';
server.stderr.on('data', chunk => { serverError += chunk.toString(); });

async function request(apiPath, options = {}) {
  const response = await fetch(baseUrl + apiPath, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  return response.json();
}
async function waitForServer() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const result = await request('/health');
      if (result.code === 0) return;
    } catch (e) {
      await new Promise(r => setTimeout(r, 50));
    }
  }
  throw new Error(`测试服务启动失败: ${serverError}`);
}

const secret = 'ev-rescue-secret-2024';
const user1Headers = { Authorization: `Bearer ${jwt.sign({ id: 1, openid: 'e2e-user-1', role: 'user' }, secret)}` };
const user2Headers = { Authorization: `Bearer ${jwt.sign({ id: 2, openid: 'e2e-user-2', role: 'user' }, secret)}` };
const driverHeaders = { Authorization: `Bearer ${jwt.sign({ id: 1, openid: 'e2e-driver', role: 'driver' }, secret)}` };
const adminHeaders = { Authorization: `Bearer ${jwt.sign({ id: 1, username: 'admin', role: 'admin' }, secret)}` };

async function runApiTests() {
  await waitForServer();

  console.log('\n[4] 司机完单录入实际补电量，超电量费并入总价');
  await check('完单 charging_kwh=8：超3度×8元=24元，总价 168+12+24=204', async () => {
    const r = await request('/driver/update-status/1', {
      method: 'POST', headers: driverHeaders,
      body: JSON.stringify({ progress: 'completed', charging_kwh: 8, after_photo: '/uploads/test.jpg' })
    });
    assert.strictEqual(r.code, 0, r.message);
    const detail = await request('/admin/orders/1', { headers: adminHeaders });
    assert.strictEqual(Number(detail.data.charging_kwh), 8);
    assert.strictEqual(Number(detail.data.kwh_fee), 24);
    assert.strictEqual(Number(detail.data.total_price), 204);
  });

  console.log('\n[5] 用户签到 API');
  await check('首次签到成功得5分，签到页信息正确', async () => {
    const sign = await request('/points/sign', { method: 'POST', headers: user1Headers });
    assert.strictEqual(sign.code, 0, sign.message);
    assert.strictEqual(sign.data.totalPoints, 5);
    const info = await request('/points/info', { headers: user1Headers });
    assert.strictEqual(info.data.todaySigned, true);
    assert.strictEqual(info.data.continuousDays, 1);
    assert.strictEqual(info.data.balance, 5);
    assert.ok(info.data.rules.tiers.length >= 2);
  });
  await check('重复签到被幂等拒绝', async () => {
    const again = await request('/points/sign', { method: 'POST', headers: user1Headers });
    assert.strictEqual(again.code, 1);
    assert.strictEqual(again.data.code, 'ALREADY_SIGNED');
  });

  console.log('\n[6] 管理员积分运营');
  await check('手动调整 +1000 分后余额为1005', async () => {
    const r = await request('/points/admin/adjust', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ user_id: 1, amount: 1000, remark: '测试补发' })
    });
    assert.strictEqual(r.code, 0, r.message);
    assert.strictEqual(r.data.balance, 1005);
  });
  await check('运营总览返回账户数与今日签到数', async () => {
    const r = await request('/points/admin/overview', { headers: adminHeaders });
    assert.strictEqual(r.code, 0);
    assert.ok(r.data.accountCount >= 1);
    assert.ok(r.data.todaySignCount >= 1);
    assert.strictEqual(r.data.rate, 100);
  });
  await check('调整不存在用户被拒绝；调整0分被拒绝', async () => {
    const r1 = await request('/points/admin/adjust', {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ user_id: 999, amount: 10 })
    });
    assert.strictEqual(r1.code, 1);
    const r2 = await request('/points/admin/adjust', {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ user_id: 1, amount: 0 })
    });
    assert.strictEqual(r2.code, 1);
  });

  console.log('\n[7] 尾款积分抵扣全链路');
  await check('抵扣试算：尾款基数174，余额1005全用 → 抵10.05元，应付163.95', async () => {
    const q = await request('/points/quote?order_id=1', { headers: user1Headers });
    assert.strictEqual(q.code, 0, q.message);
    assert.strictEqual(q.data.baseAmount, 174);
    assert.strictEqual(q.data.maxDeductAmount, 52.2);
    assert.strictEqual(q.data.usePoints, 1005);
    assert.strictEqual(q.data.deductAmount, 10.05);
    assert.strictEqual(q.data.payableAmount, 163.95);
  });
  await check('摘要接口返回 points_quote 与订单电量字段', async () => {
    const s = await request('/payments/order/1/summary', { headers: user1Headers });
    assert.strictEqual(s.code, 0);
    assert.strictEqual(s.data.points_quote.usePoints, 1005);
    assert.strictEqual(s.data.order.kwh_fee, 24);
    assert.strictEqual(s.data.order.charging_kwh, 8);
  });
  await check('尾款支付使用1005积分：支付成功，订单留痕，余额清零', async () => {
    const pay = await request('/payments/order/1/final', {
      method: 'POST', headers: user1Headers,
      body: JSON.stringify({ mode: 'mock', pay_type: 'mock', use_points: 1005 })
    });
    assert.strictEqual(pay.code, 0, pay.message);
    assert.strictEqual(pay.data.point_used, 1005);
    assert.strictEqual(pay.data.point_discount_amount, 10.05);
    assert.strictEqual(pay.data.final_pay_amount, 163.95);
    assert.strictEqual(pay.data.payment_status, 'paid');
    const info = await request('/points/info', { headers: user1Headers });
    assert.strictEqual(info.data.balance, 0);
    const detail = await request('/admin/orders/1', { headers: adminHeaders });
    assert.strictEqual(Number(detail.data.point_used), 1005);
    assert.strictEqual(Number(detail.data.point_discount_amount), 10.05);
  });
  await check('积分明细分页包含 order_deduct 流水', async () => {
    const r = await request('/points/records?change_type=order_deduct', { headers: user1Headers });
    assert.strictEqual(r.code, 0);
    assert.ok(r.data.list.length >= 1);
    assert.strictEqual(r.data.list[0].change_amount, -1005);
  });

  console.log('\n[8] 退款积分返还');
  await check('押金退款后1005积分原样返还，订单抵扣留痕清零', async () => {
    const r = await request('/payments/order/1/refund', {
      method: 'POST', headers: user1Headers, body: JSON.stringify({ reason: '测试退款' })
    });
    assert.strictEqual(r.code, 0, r.message);
    const info = await request('/points/info', { headers: user1Headers });
    assert.strictEqual(info.data.balance, 1005);
    const detail = await request('/admin/orders/1', { headers: adminHeaders });
    assert.strictEqual(Number(detail.data.point_used), 0);
    const records = await request('/points/records?change_type=refund', { headers: user1Headers });
    assert.ok(records.data.list.some(x => x.change_amount === 1005));
  });

  console.log('\n[9] 后台定价电量字段与积分配置校验');
  await check('定价更新基础电量6度/超电量单价9元并回读验证', async () => {
    const w = await request('/admin/pricing/1', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ baseKwh: 6, extraKwhPrice: 9 })
    });
    assert.strictEqual(w.code, 0, w.message);
    const list = await request('/admin/pricing', { headers: adminHeaders });
    const row = list.data.find(x => Number(x.id) === 1);
    assert.strictEqual(Number(row.base_kwh), 6);
    assert.strictEqual(Number(row.extra_kwh_price), 9);
    // 未传字段沿用现值（局部更新）
    assert.ok(Number(row.day_price) > 0);
  });
  await check('非法电量值被拒绝', async () => {
    const r = await request('/admin/pricing/1', {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ baseKwh: -1 })
    });
    assert.strictEqual(r.code, 1);
  });
  await check('积分汇率越界拒绝、合法值通过；签到规则坏JSON拒绝、好JSON通过', async () => {
    const badRate = await request('/admin/config', {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ key: 'points_rate', value: '0' })
    });
    assert.strictEqual(badRate.code, 1);
    const okRate = await request('/admin/config', {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ key: 'points_rate', value: '200' })
    });
    assert.strictEqual(okRate.code, 0);
    const badJson = await request('/admin/config', {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ key: 'sign_tier_rules', value: '[not-json' })
    });
    assert.strictEqual(badJson.code, 1);
    const okJson = await request('/admin/config', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ key: 'sign_tier_rules', value: '[{"day":3,"bonus":15,"name":"连续3天"}]' })
    });
    assert.strictEqual(okJson.code, 0);
  });

  console.log('\n[10] 零积分用户边界');
  await check('无积分余额用户试算 usePoints=0；/info 带 points_balance 字段', async () => {
    const q = await request('/points/quote?amount=100', { headers: user2Headers });
    assert.strictEqual(q.code, 0);
    assert.strictEqual(q.data.usePoints, 0);
    assert.strictEqual(q.data.deductAmount, 0);
    const info = await request('/user/info', { headers: user2Headers });
    assert.strictEqual(info.code, 0);
    assert.strictEqual(info.data.points_balance, 0);
  });
}

runApiTests()
  .catch(e => {
    failures += 1;
    console.error('测试流程异常中断:', e);
  })
  .finally(() => {
    server.kill();
    try { fs.unlinkSync(dbFile); } catch (e) { /* 忽略清理失败 */ }
    console.log(`\n${failures === 0 ? '✅ 全部测试通过' : `❌ ${failures} 项断言失败`}`);
    process.exit(failures === 0 ? 0 : 1);
  });
