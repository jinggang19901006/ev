/**
 * 支付防逃单模块
 * 核心机制 = 押金（前置约束） + 尾款（后付） + 信用积分（长效约束）
 *
 * 接口一览：
 *  - GET  /api/payments/order/:id/summary  用户下单页/追踪页：查看押金/尾款/可用服务卡
 *  - POST /api/payments/order/:id/deposit  预支付押金（调微信统一支付/MVP模拟）
 *  - POST /api/payments/wechat/notify       微信支付回调（生产）
 *  - POST /api/payments/order/:id/final    服务完成后支付尾款（可选服务卡抵扣）
 *  - POST /api/payments/order/:id/refund   取消订单后退还押金（MVP模拟，生产调微信退款API）
 *  - GET  /api/payments/records/mine        我的支付流水
 *  - POST /api/payments/admin/run-escape-job  管理员/定时：扫超时未支付单，扣信用分=逃单
 *  - GET  /api/payments/admin/records       后台支付流水
 *  - GET  /api/payments/admin/credit/:userId  用户信用积分历史
 *  - POST /api/payments/admin/credit/adjust  手动调整信用积分（客服处理申诉）
 */

const helpers = require('../utils/helpers');
const dispatch = require('../utils/order_dispatch');
const settlement = require('../utils/order_settlement');
const wechatpay = require('../utils/wechatpay');
const time = require('../utils/time');

module.exports = function (authMiddleware, adminAuthMiddleware) {
  const router = require('express').Router();
  const db = require('../db');

  /** 生成系统内部流水号：PAY + 时间戳 + 4位随机 */
  const genTxn = () => 'PAY' + Date.now().toString() + Math.floor(1000 + Math.random() * 9000);

  const runDispatchSafely = async order => {
    try {
      return await dispatch.dispatchOrder(order);
    } catch (error) {
      return { ok: false, assigned: false, message: error.message || '腾讯地图路线计算失败' };
    }
  };

  /** 写入支付记录 */
  const insertPayment = (row) => {
    const rec = {
      id: db.nextId('payment_records'),
      transaction_id: row.transaction_id || genTxn(),
      order_id: row.order_id,
      user_id: row.user_id,
      driver_id: row.driver_id || null,
      biz_type: row.biz_type,   // deposit / final_pay / refund / card_redeem
      pay_type: row.pay_type || 'wechat',       // wechat / alipay / balance / mock
      pay_channel: row.pay_channel || 'mnp',    // mnp / h5 / app / admin
      amount: row.amount,
      status: row.status || 'pending',
      third_party_no: row.third_party_no || '',
      refund_amount: row.refund_amount || 0,
      refund_at: row.refund_at || null,
      remark: row.remark || '',
      raw_callback: row.raw_callback || null,
      created_at: db.now(),
      paid_at: row.paid_at || null
    };
    (db.data.payment_records = db.data.payment_records || []).push(rec);
    return rec;
  };

  /** 查订单+权限校验：必须是该订单的用户或管理员 */
  const loadOrderAndAuth = (id, req) => {
    const order = (db.data.orders || []).find(o => o.id === Number(id));
    if (!order) return { error: '订单不存在' };
    const isUser = req.user?.role === 'user' && Number(req.user.id) === Number(order.user_id);
    const isAdmin = req.admin?.id;
    if (!isUser && !isAdmin) return { error: '无权访问该订单' };
    return { order, isUser, isAdmin };
  };

  /**
   * 解析订单车主的微信 openid（JSAPI 支付必填）
   * 优先 users.openid，回退 unified_accounts.wx_openid
   */
  const resolveOrderOpenid = (order) => {
    const user = (db.data.users || []).find(u => u.id === Number(order.user_id));
    if (user && user.openid) return String(user.openid);
    if (user && user.phone) {
      const acc = (db.data.unified_accounts || []).find(a => a.phone === user.phone);
      if (acc && acc.wx_openid) return String(acc.wx_openid);
    }
    return '';
  };

  /**
   * 支付成功落账（微信回调 / 主动对账共用），幂等
   * 处理押金置 paid + 触发派单；尾款置 paid + 结算 + 累计消费 + 按时支付信用奖励
   */
  const markTxnPaid = (txn, wxData) => {
    if (!txn || txn.status === 'paid') return { order: null, txn, changed: false };
    txn.status = 'paid';
    txn.paid_at = db.now();
    txn.raw_callback = JSON.stringify(wxData || {});
    if (wxData && wxData.transaction_id) txn.third_party_no = wxData.transaction_id;
    const order = (db.data.orders || []).find(o => o.id === txn.order_id);
    if (order) {
      if (txn.biz_type === 'deposit') {
        order.deposit_status = 'paid';
        if (order.payment_status === 'unpaid') order.payment_status = 'deposit_paid';
      } else if (txn.biz_type === 'final_pay') {
        order.payment_status = 'paid';
        order.user_confirmed_at = order.user_confirmed_at || db.now();
        settlement.settleOrder(order, { settledAt: txn.paid_at || db.now() });
        // 用户累计消费
        const user = (db.data.users || []).find(u => u.id === order.user_id);
        if (user) {
          user.total_orders = (user.total_orders || 0) + 1;
          user.total_spent = +((user.total_spent || 0) + ((order.total_price || 0) - (order.refund_amount || 0))).toFixed(2);
        }
        // 按时支付信用奖励
        if (order.complete_time) {
          const ctMs = time.parse(order.complete_time).getTime();
          const h = ctMs ? (Date.now() - ctMs) / 3600000 : 0;
          const timeout = Number(db.getConfig('unpaid_pay_timeout_hours', '24'));
          const bonus = Number(db.getConfig('pay_on_time_bonus_score', '2'));
          if (h <= timeout) {
            helpers.changeCreditScore(order.user_id, bonus, `按时支付订单${order.order_no}奖励${bonus}分`);
          }
        }
      }
    }
    db.save();
    return { order, txn, changed: true };
  };

  // -----------------------------------------------------------
  // 1. 订单支付摘要（押金多少？已付多少？服务卡抵扣预估？应付尾款？）
  // -----------------------------------------------------------
  router.get('/order/:id/summary', authMiddleware, (req, res) => {
    const { order, error } = loadOrderAndAuth(req.params.id, req);
    if (error) return res.json({ code: 400, message: error });
    const driver = (db.data.drivers || []).find(item => Number(item.id) === Number(order.driver_id));
    const total = +(order.total_price || 0).toFixed(2);
    const dep = helpers.calcDeposit(total);
    const depositAmount = order.deposit_status === 'paid'
      ? Number(order.deposit_amount || 0)
      : Number(dep.deposit || 0);
    const depositPaid = order.deposit_status === 'paid' ? depositAmount : 0;
    const cardDiscount = +(order.card_discount_amount || 0).toFixed(2);
    const finalPayBeforeCard = Math.max(0, +(total - depositPaid).toFixed(2));
    const finalPay = Math.max(0, +(finalPayBeforeCard - cardDiscount).toFixed(2));

    // 车型中文映射（与小程序 home-user 的 vehicleSizes 文案一致）
    const VEHICLE_CN = {
      small: '小型轿车(A级)',
      medium: '中型轿车/SUV',
      large: '大型车(MPV)',
      '*': '通用车型'
    };
    const vehicleCn = VEHICLE_CN[order.vehicle_type] || (order.vehicle_type || '未知车型');
    const timeType = Number(order.is_night) === 1 ? 'night' : 'day';
    const escapeFlagged = Number(order.escape_flagged || 0) === 1;

    // 该用户对该车型的可用服务卡
    let myCards = [];
    if (req.user?.role === 'user') {
      myCards = (db.data.service_cards || [])
        .filter(c => Number(c.user_id) === Number(req.user.id) && ['unused', 'active'].includes(c.status))
        .map(c => {
          const chk = helpers.canUseCard(c, { vehicle_type: order.vehicle_type }, req.user.id);
          const remainingUses = Math.max(0, (c.total_uses || 1) - (c.used_count || 0));
          const price = Number(c.price || 0);
          // name 优先用 remark，否则用"¥xx 通用救援卡（x次）"
          let name = c.remark && String(c.remark).trim() ? String(c.remark).split('|')[0].trim() : '';
          if (!name) name = `¥${price}${c.vehicle_type === '*' ? '通用' : VEHICLE_CN[c.vehicle_type] || ''}救援卡(${remainingUses}次)`;
          return {
            id: c.id,
            code: c.card_no,                        // WXML: item.code
            card_no: c.card_no,                     // 兼容旧字段
            name,                                   // WXML: item.name
            discount_amount: price,                 // WXML: item.discount_amount
            price,
            expires_at: c.expired_at || '长期有效', // WXML: item.expires_at（显示用）
            expired_at: c.expired_at,               // 兼容旧字段
            vehicle_type: c.vehicle_type,
            remaining_uses: remainingUses,
            applicable: chk.ok,
            status: c.status
          };
        });
    }

    // 积分抵扣试算（基于服务卡抵扣后的尾款基数；服务端为唯一计价权威）
    let pointsQuote = null;
    if (req.user?.role === 'user') {
      try {
        const points = require('../utils/points');
        pointsQuote = points.quoteDeduction(req.user.id, finalPayBeforeCard);
      } catch (e) {
        console.error('points quote failed:', e.message);
      }
    }

    res.json({
      code: 0, message: 'ok',
      data: {
        // ============== 旧字段兼容（保留） ==============
        order_id: order.id,
        order_no: order.order_no,
        status: order.status,
        total_price: total,
        deposit: { ratio: dep.ratio, min: dep.min, should_pay: depositAmount },
        deposit_status: order.deposit_status,
        deposit_paid: depositPaid,
        card_discount_amount: cardDiscount,
        final_pay_before_card: finalPayBeforeCard,
        final_pay_amount: finalPay,
        payment_status: order.payment_status,
        settlement_status: order.settlement_status || 'unsettled',
        available_cards: myCards,
        overdue_hours: Number(db.getConfig('unpaid_pay_timeout_hours', '24')),
        credit_score: helpers.getCreditScore(order.user_id),
        escape_flagged: escapeFlagged,
        // 积分抵扣
        point_used: Number(order.point_used || 0),
        point_discount_amount: Number(order.point_discount_amount || 0),
        points_quote: pointsQuote,

        // ============== 新字段：对齐 payment-pay.wxml 绑定（渲染空的根因） ==============
        vehicle_size_cn: vehicleCn,
        deposit_ratio: dep.ratio,
        deposit_min: dep.min,
        deposit_amount: depositAmount,
        order: {
          id: order.id,
          order_no: order.order_no,
          vehicle_type: order.vehicle_type,
          distance_km: Number(order.distance_km || 0),
          distance_source: order.distance_source || 'unavailable',
          distance_is_estimate: Number(order.distance_is_estimate || 0),
          distance_calculated_at: order.distance_calculated_at || null,
          route_duration_minutes: order.route_duration_minutes,
          route_policy: order.route_policy || null,
          time_type: timeType,
          is_night: Number(order.is_night || 0),
          total_amount: total,
          total_price: total,
          deposit_status: order.deposit_status || 'unpaid',
          payment_status: order.payment_status || 'unpaid',
          settlement_status: order.settlement_status || 'unsettled',
          status: order.status,
          driver_name: driver?.name || '',
          driver_rating: Number(driver?.rating || 5),
          user_rating: order.user_rating,
          user_comment: order.user_comment || '',
          escape_flagged: escapeFlagged,
          address: order.pickup_address || '',
          base_kwh: Number(order.base_kwh || 0),
          extra_kwh_price: Number(order.extra_kwh_price || 0),
          charging_kwh: Number(order.charging_kwh || 0),
          kwh_fee: Number(order.kwh_fee || 0),
          point_used: Number(order.point_used || 0),
          point_discount_amount: Number(order.point_discount_amount || 0)
        }
      }
    });
  });

  // -----------------------------------------------------------
  // 2. 押金支付（下单后必须立即支付，否则订单不会进入派单池 pending → accepted）
  //    MVP：mode=mock 直接成功；生产 mode=wechat 调用微信统一下单返回 prepay_id + paySign
  // -----------------------------------------------------------
  router.post('/order/:id/deposit', authMiddleware, async (req, res) => {
    const { order, error } = loadOrderAndAuth(req.params.id, req);
    if (error) return res.json({ code: 400, message: error });
    if (order.status === 'cancelled') return res.json({ code: 400, message: '订单已取消' });
    // 幂等：押金已支付时返回 code:0（非错误码），前端不误弹错、不可重复扣款
    if (order.deposit_status === 'paid') {
      const dispatchResult = order.status === 'pending' ? await runDispatchSafely(order) : null;
      return res.json({
        code: 0,
        message: '押金已支付，无需重复支付',
        data: {
          mode: 'idempotent',
          already_paid: true,
          amount: order.deposit_amount || 0,
          deposit_status: 'paid',
          payment_status: order.payment_status,
          dispatch: dispatchResult
        }
      });
    }

    const total = +(order.total_price || 0).toFixed(2);
    const dep = helpers.calcDeposit(total);
    order.deposit_amount = dep.deposit;
    order.deposit_status = 'unpaid';

    const { mode = 'wechat', pay_type = 'wechat' } = req.body || {};
    const useMock = mode === 'mock' || pay_type === 'mock';
    // 生产环境硬拦截模拟支付：仅 SMS_MODE=dev 联调可用
    if (useMock && helpers.getSmsMode() !== 'dev') {
      return res.status(400).json({ code: 400, message: '生产环境不支持模拟支付，请使用微信支付' });
    }
    const rec = insertPayment({
      order_id: order.id, user_id: order.user_id, driver_id: order.driver_id,
      biz_type: 'deposit', pay_type, amount: dep.deposit, status: 'pending',
      remark: `押金，比例${dep.ratio},最低${dep.min},总额${total}`
    });

    if (useMock) {
      // MVP 模拟支付成功
      rec.status = 'paid';
      rec.paid_at = db.now();
      rec.third_party_no = 'MOCK_' + rec.transaction_id;
      order.deposit_status = 'paid';
      order.payment_status = order.payment_status === 'unpaid' ? 'deposit_paid' : order.payment_status;
      db.save();
      const dispatchResult = await runDispatchSafely(order);
      return res.json({
        code: 0, message: '【模拟】押金支付成功',
        data: {
          mode: 'mock',
          amount: dep.deposit,
          transaction_id: rec.transaction_id,
          deposit_status: order.deposit_status,
          dispatch: dispatchResult
        }
      });
    }

    // 生产：微信支付 v3 JSAPI 真实下单
    if (!wechatpay.isConfigured()) {
      return res.json({ code: 400, message: '微信支付尚未配置商户参数，请联系管理员或使用模拟支付模式' });
    }
    const openid = resolveOrderOpenid(order);
    if (!openid) {
      return res.json({
        code: 400,
        message: '支付前需获取微信授权，请重新点击支付',
        need_bind_openid: true
      });
    }
    let created;
    try {
      created = await wechatpay.createJsapiOrder({
        outTradeNo: rec.transaction_id,
        description: `汇援救援押金-订单${order.order_no || order.id}`,
        amountFen: Math.round(dep.deposit * 100),
        openid,
        attach: `order:${order.id};biz:deposit`
      });
    } catch (e) {
      rec.status = 'failed';
      rec.remark += '；下单失败：' + (e.message || '未知错误');
      db.save();
      return res.json({ code: 400, message: '微信支付下单失败：' + (e.message || '请稍后重试') });
    }
    rec.prepay_id = created.prepayId;
    rec.payment_params = created.paymentParams;
    db.save();
    res.json({
      code: 0, message: '已发起微信支付',
      data: {
        mode: 'wechat',
        need_wx_pay: true,
        amount: dep.deposit,
        payment_params: created.paymentParams,
        transaction_id: rec.transaction_id,
        deposit_status: order.deposit_status
      }
    });
  });

  // -----------------------------------------------------------
  // 3. 微信支付回调（生产，v3 验签 + AES-GCM 解密，原始报文见 server.js raw 中间件）
  // -----------------------------------------------------------
  router.post('/wechat/notify', async (req, res) => {
    const fail = (message, status = 401) => {
      console.error('[wechatpay notify] 验签/处理失败:', message);
      return res.status(status).json({ code: 'FAIL', message });
    };
    let rawBody = req.body;
    if (!Buffer.isBuffer(rawBody)) {
      // 兜底：若上游已解析为对象，重新序列化（仅在中间件漏配时发生，验签可能失败）
      rawBody = Buffer.from(JSON.stringify(rawBody || {}), 'utf8');
    }
    let resource;
    try {
      resource = await wechatpay.parseNotify(req.headers, rawBody);
    } catch (e) {
      return fail(e.message || '回调验签失败');
    }
    const txn = (db.data.payment_records || []).find(r => r.transaction_id === resource.out_trade_no);
    if (!txn) {
      console.warn('[wechatpay notify] 找不到本地流水:', resource.out_trade_no);
      // 仍回 SUCCESS，避免微信反复重试不存在的订单
      return res.json({ code: 'SUCCESS', message: 'OK' });
    }
    if (resource.trade_state !== 'SUCCESS') {
      txn.remark = (txn.remark || '') + `；回调状态:${resource.trade_state || 'UNKNOWN'}`;
      db.save();
      return res.json({ code: 'SUCCESS', message: 'OK' });
    }
    const result = markTxnPaid(txn, resource);
    if (result.order && txn.biz_type === 'deposit' && result.order.status === 'pending') {
      await runDispatchSafely(result.order);
    }
    res.json({ code: 'SUCCESS', message: 'OK' });
  });

  /**
   * 3.1 支付结果主动对账（前端 wx.requestPayment 成功后调用，防止回调延迟/丢失）
   * POST /api/payments/order/:id/sync
   */
  router.post('/order/:id/sync', authMiddleware, async (req, res) => {
    const { order, error } = loadOrderAndAuth(req.params.id, req);
    if (error) return res.json({ code: 400, message: error });
    if (!wechatpay.isConfigured()) {
      return res.json({ code: 400, message: '微信支付未配置，无法对账' });
    }
    const pendings = (db.data.payment_records || [])
      .filter(r => r.order_id === order.id && r.status === 'pending' && r.pay_type !== 'mock')
      .sort((a, b) => b.id - a.id);
    for (const txn of pendings) {
      try {
        const wxOrder = await wechatpay.queryOrderByOutTradeNo(txn.transaction_id);
        if (wxOrder.trade_state === 'SUCCESS') {
          markTxnPaid(txn, wxOrder);
          if (txn.biz_type === 'deposit' && order.status === 'pending') {
            await runDispatchSafely(order);
          }
        }
      } catch (e) {
        console.error('[wechatpay sync] 查询失败:', txn.transaction_id, e.message);
      }
    }
    const latest = (db.data.payment_records || [])
      .filter(r => r.order_id === order.id)
      .sort((a, b) => b.id - a.id)[0];
    res.json({
      code: 0, message: 'ok',
      data: {
        deposit_status: order.deposit_status,
        payment_status: order.payment_status,
        latest_txn_status: latest ? latest.status : null
      }
    });
  });

  /**
   * 3.2 支付前补绑 openid（短信注册用户从未微信登录时，JSAPI 支付必需）
   * POST /api/payments/bind-openid { code }
   */
  router.post('/bind-openid', authMiddleware, async (req, res) => {
    const { code } = req.body || {};
    if (!code) return res.json({ code: 400, message: '缺少微信登录 code' });
    const wx = await helpers.wxCode2Session(code);
    if (!wx || wx.error || !wx.openid) {
      return res.json({ code: 400, message: '微信授权失败：' + ((wx && wx.error) || '未获取到 openid') });
    }
    const openid = String(wx.openid);
    if (req.user.role === 'user') {
      const user = (db.data.users || []).find(u => u.id === Number(req.user.id));
      if (user) user.openid = user.openid || openid;
    } else if (req.user.role === 'driver') {
      const driver = (db.data.drivers || []).find(d => d.id === Number(req.user.id));
      if (driver) driver.openid = driver.openid || openid;
    }
    if (req.user.account_id) {
      const account = (db.data.unified_accounts || []).find(a => a.id === Number(req.user.account_id));
      if (account) account.wx_openid = account.wx_openid || openid;
    }
    db.save();
    res.json({ code: 0, message: 'ok', data: { openid } });
  });

  // -----------------------------------------------------------
  // 4. 订单完成后，支付尾款（支持 微信/MVP模拟 + 优先扣服务卡 + 押金转尾款）
  // -----------------------------------------------------------
  router.post('/order/:id/final', authMiddleware, async (req, res) => {
    try {
      const { order, error } = loadOrderAndAuth(req.params.id, req);
      if (error) return res.json({ code: 400, message: error });
      if (order.status !== 'completed') return res.json({ code: 400, message: '订单未完成，暂时不能支付尾款' });
      // 幂等：尾款已结清返回 code:0，避免重复扣款/误弹错误
      if (order.payment_status === 'paid') {
        const settlementResult = settlement.settleOrder(order);
        return res.json({
          code: 0, message: '订单已支付，无需重复支付',
          data: {
            already_paid: true,
            need_pay: false,
            payment_status: 'paid',
            final_pay_amount: order.final_pay_amount || 0,
            settlement_status: order.settlement_status,
            driver_income: settlementResult.driverIncome || Number(order.driver_income || 0)
          }
        });
      }

      const { mode = 'wechat', pay_type = 'wechat', card_id, use_points } = req.body || {};
      const useMock = mode === 'mock' || pay_type === 'mock';
      // 生产环境硬拦截模拟支付：仅 SMS_MODE=dev 联调可用
      if (useMock && helpers.getSmsMode() !== 'dev') {
        return res.status(400).json({ code: 400, message: '生产环境不支持模拟支付，请使用微信支付' });
      }

      // 真实微信支付前置校验：未配置商户参数 / 车主无 openid 时，在任何抵扣落账前直接拒绝
      if (!useMock) {
        if (!wechatpay.isConfigured()) {
          return res.json({ code: 400, message: '微信支付尚未配置商户参数，请联系管理员' });
        }
        if (!resolveOrderOpenid(order)) {
          return res.json({ code: 400, message: '支付前需获取微信授权，请重新点击支付', need_bind_openid: true });
        }
      }

      // 4.1 先用服务卡抵扣（可选）
      let discount = 0;
      if (card_id) {
        const r = helpers.redeemCard(Number(card_id), order, order.user_id);
        if (!r.ok) return res.json({ code: 400, message: '服务卡抵扣失败：' + r.message });
        discount = r.card_discount_amount;
        order.use_card_id = card_id;
        order.card_discount_amount = discount;
      }
      const total = +(order.total_price || 0).toFixed(2);
      const deposit = +(order.deposit_status === 'paid' ? (order.deposit_amount || 0) : 0).toFixed(2);
      const afterCard = Math.max(0, +(total - deposit - discount).toFixed(2));

      // 4.2 积分抵扣（可选，服务端按后台汇率/比例上限重新试算，前端传值仅作意向）
      const points = require('../utils/points');
      let pointUsed = 0;
      let pointDiscount = 0;
      if (use_points !== undefined && use_points !== null && Number(use_points) > 0) {
        if (!points.isDeductEnabled()) {
          return res.json({ code: 400, message: '积分抵扣功能未开启' });
        }
        const quote = points.quoteDeduction(order.user_id, afterCard, Number(use_points));
        if (quote.usePoints <= 0 || quote.deductAmount <= 0) {
          return res.json({ code: 400, message: '当前订单或积分余额不满足抵扣条件' });
        }
        const spend = points.spendPoints(
          order.user_id,
          quote.usePoints,
          `订单${order.order_no}尾款积分抵扣`,
          order.id
        );
        if (!spend.ok) return res.json({ code: 400, message: spend.message });
        pointUsed = quote.usePoints;
        pointDiscount = quote.deductAmount;
        order.point_used = pointUsed;
        order.point_discount_amount = pointDiscount;
      }
      const finalPay = Math.max(0, +(afterCard - pointDiscount).toFixed(2));
      order.final_pay_amount = finalPay;

      // 4.2 若抵扣后为0 → 直接成功
      let needPay = finalPay > 0.001;
      let rec;
      if (needPay) {
        rec = insertPayment({
          order_id: order.id, user_id: order.user_id, driver_id: order.driver_id,
          biz_type: 'final_pay', pay_type, amount: finalPay, status: 'pending',
          remark: `尾款，总${total}押金${deposit}卡抵${discount}积分抵${pointDiscount}`
        });
        if (useMock) {
          rec.status = 'paid';
          rec.paid_at = db.now();
          rec.third_party_no = 'MOCK_' + rec.transaction_id;
          needPay = false;
        } else {
          // 真实 v3 JSAPI 下单；失败时回滚已扣积分，避免资产悬挂
          let created;
          try {
            created = await wechatpay.createJsapiOrder({
              outTradeNo: rec.transaction_id,
              description: `汇援救援尾款-订单${order.order_no || order.id}`,
              amountFen: Math.round(finalPay * 100),
              openid: resolveOrderOpenid(order),
              attach: `order:${order.id};biz:final_pay`
            });
          } catch (e) {
            if (pointUsed > 0) {
              try { points.refundPoints(order.user_id, pointUsed, `尾款下单失败，积分返还`, order.id); } catch (re) {}
            }
            rec.status = 'failed';
            rec.remark += '；下单失败：' + (e.message || '未知错误');
            db.save();
            return res.json({ code: 400, message: '微信支付下单失败：' + (e.message || '请稍后重试') });
          }
          rec.prepay_id = created.prepayId;
          rec.payment_params = created.paymentParams;
        }
      } else {
        // 尾款为0的记录（0元支付）
        rec = insertPayment({
          order_id: order.id, user_id: order.user_id, driver_id: order.driver_id,
          biz_type: 'final_pay', pay_type: 'free', amount: 0, status: 'paid',
          paid_at: db.now(), remark: `押金+服务卡+积分覆盖100%，无需支付`
        });
      }

      let creditAfter = helpers.getCreditScore(order.user_id);
      let settlementResult = null;
      if (!needPay) {
        order.payment_status = 'paid';
        order.user_confirmed_at = order.user_confirmed_at || db.now();
        settlementResult = settlement.settleOrder(order);
        // 更新用户累计消费
        const user = (db.data.users || []).find(u => u.id === order.user_id);
        if (user) {
          user.total_orders = (user.total_orders || 0) + 1;
          user.total_spent = +((user.total_spent || 0) + (total - (order.refund_amount || 0))).toFixed(2);
        }
        // 按时支付奖励：完成后24h内支付加信用积分
        if (order.complete_time) {
          const ct = order.complete_time || '';
          const ctMs = time.parse(ct).getTime();
          const h = ctMs ? (Date.now() - ctMs) / 3600000 : 0;
          const timeout = Number(db.getConfig('unpaid_pay_timeout_hours', '24'));
          const bonus = Number(db.getConfig('pay_on_time_bonus_score', '2'));
          if (h <= timeout) {
            helpers.changeCreditScore(order.user_id, bonus, `按时支付订单${order.order_no}奖励${bonus}分`);
            creditAfter = helpers.getCreditScore(order.user_id);
          }
        }
      }

      db.save();
      let paymentParams = null;
      if (needPay && rec && rec.prepay_id) {
        // 重新组装小程序调起参数（createJsapiOrder 内部已签名，这里从缓存无法取回，故下单时直接挂 rec）
        paymentParams = rec.payment_params || null;
      }
      res.json({
        code: 0, message: needPay ? '已发起微信支付，请完成支付' : '支付成功',
        data: {
          need_pay: needPay,
          need_wx_pay: needPay,
          payment_params: paymentParams,
          total_price: total,
          deposit_used: deposit,
          card_discount: discount,
          card_discount_amount: discount,
          point_used: pointUsed,
          point_discount_amount: pointDiscount,
          final_pay_amount: finalPay,
          payment_status: order.payment_status,
          settlement_status: order.settlement_status,
          driver_income: settlementResult ? settlementResult.driverIncome : 0,
          transaction_id: rec.transaction_id,
          credit_score_after: creditAfter,
          credit_score: creditAfter
        }
      });
    } catch (e) { res.status(500).json({ code: 500, message: e.message }); }
  });

  // -----------------------------------------------------------
  // 5. 押金退回（订单取消时调用，退还押金的 payment_records + order.deposit_status=refunded）
  // -----------------------------------------------------------
  router.post('/order/:id/refund', authMiddleware, async (req, res) => {
    const { order, error } = loadOrderAndAuth(req.params.id, req);
    if (error) return res.json({ code: 400, message: error });
    if (order.deposit_status !== 'paid') return res.json({ code: 400, message: '无可退押金' });
    const { reason = '订单取消' } = req.body || {};
    const lastDeposit = (db.data.payment_records || [])
      .filter(r => r.order_id === order.id && r.biz_type === 'deposit' && r.status === 'paid')
      .sort((a, b) => b.id - a.id)[0];
    if (!lastDeposit) return res.json({ code: 400, message: '未找到押金支付记录' });
    const refundAmount = +(lastDeposit.amount || 0).toFixed(2);

    // 真实微信支付单走 v3 退款；mock 单或未配置商户参数时保留本地退款（开发/兜底）
    const isRealWxTxn = lastDeposit.pay_type !== 'mock'
      && lastDeposit.third_party_no
      && !String(lastDeposit.third_party_no).startsWith('MOCK_');
    let wxRefundNo = '';
    let refundProcessing = false;
    if (isRealWxTxn) {
      if (!wechatpay.isConfigured()) {
        return res.json({ code: 400, message: '微信支付参数缺失，无法发起真实退款，请联系管理员' });
      }
      const outRefundNo = 'RFD' + Date.now() + Math.floor(1000 + Math.random() * 9000);
      try {
        const refundResp = await wechatpay.refund({
          outTradeNo: lastDeposit.transaction_id,
          outRefundNo,
          reason,
          totalFen: Math.round(lastDeposit.amount * 100),
          refundFen: Math.round(refundAmount * 100)
        });
        wxRefundNo = refundResp.refund_id || outRefundNo;
        refundProcessing = refundResp.status === 'PROCESSING';
      } catch (e) {
        return res.json({ code: 400, message: '微信退款失败：' + (e.message || '请稍后重试') });
      }
    }

    lastDeposit.status = 'refunded';
    lastDeposit.refund_amount = refundAmount;
    lastDeposit.refund_at = db.now();
    lastDeposit.remark = (lastDeposit.remark || '') + '；退款原因：' + reason + (refundProcessing ? '；微信退款处理中' : '');
    order.deposit_status = 'refunded';
    order.refund_amount = +((order.refund_amount || 0) + refundAmount).toFixed(2);
    // 退款流水
    insertPayment({
      order_id: order.id, user_id: order.user_id, driver_id: order.driver_id,
      biz_type: 'refund', pay_type: lastDeposit.pay_type, amount: -refundAmount,
      status: refundProcessing ? 'processing' : 'paid', paid_at: db.now(),
      remark: `押金退款：${reason},关联流水${lastDeposit.transaction_id}`,
      third_party_no: wxRefundNo || lastDeposit.third_party_no
    });
    // 若该单已发生积分抵扣，随退款一并返还积分
    if (Number(order.point_used || 0) > 0) {
      try {
        const points = require('../utils/points');
        points.refundPoints(
          order.user_id,
          Number(order.point_used),
          `订单${order.order_no}退款，积分返还`,
          order.id
        );
        order.point_used = 0;
        order.point_discount_amount = 0;
      } catch (e) {
        console.error('退款积分返还失败:', e.message);
      }
    }
    db.save();
    const msg = isRealWxTxn
      ? (refundProcessing ? '退款申请已受理，微信处理中，请注意查收' : '微信退款成功，请注意查收')
      : '退款成功（本地模拟通道）';
    res.json({ code: 0, message: msg, data: { refund_amount: refundAmount, wx_refund_no: wxRefundNo } });
  });

  // -----------------------------------------------------------
  // 6. 我的支付流水（分页）
  // -----------------------------------------------------------
  router.get('/records/mine', authMiddleware, (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const ps = Math.min(100, Math.max(1, Number(req.query.pageSize) || 20));
    let rows = (db.data.payment_records || []).slice();
    if (req.user?.role === 'user') rows = rows.filter(r => Number(r.user_id) === Number(req.user.id));
    else rows = rows.filter(r => Number(r.driver_id) === Number(req.user.id));
    rows.sort((a, b) => b.id - a.id);
    const total = rows.length;
    const list = rows.slice((page - 1) * ps, page * ps);
    res.json({ code: 0, message: 'ok', data: { total, list } });
  });

  // ================ 管理后台接口 ================
  /**
   * 7. 扫订单：完成后超过 unpaid_pay_timeout_hours 且 payment_status !== paid
   *    → 标为逃单，扣信用积分（可定时任务/管理员手动触发）
   */
  router.post('/admin/run-escape-job', adminAuthMiddleware, (req, res) => {
    const timeout = Number(db.getConfig('unpaid_pay_timeout_hours', '24'));
    const penalty = Number(db.getConfig('escape_penalty_score', '30'));
    const completed = (db.data.orders || []).filter(o =>
      o.status === 'completed' && o.payment_status !== 'paid' && !!o.complete_time
    );
    let escapeCount = 0;
    for (const o of completed) {
      const h = (Date.now() - time.parse(o.complete_time).getTime()) / 3600000;
      if (h >= timeout && o.escape_flagged !== 1) {
        o.escape_flagged = 1;
        o.escape_at = db.now();
        helpers.changeCreditScore(o.user_id, -Math.abs(penalty), `订单${o.order_no}超过${timeout}h未支付，判定逃单，扣${penalty}分`);
        escapeCount++;
      }
    }
    db.save();
    res.json({ code: 0, message: `扫描完成：共检查${completed.length}单，新判定逃单${escapeCount}单`, data: { scanned: completed.length, escape_count: escapeCount, scanned_count: completed.length, penalized_count: escapeCount, timeout_hours: timeout, penalty } });
  });

  /** 8. 后台：支付流水查询 */
  router.get('/admin/records', adminAuthMiddleware, (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const ps = Math.min(500, Math.max(1, Number(req.query.pageSize) || 30));
    let rows = (db.data.payment_records || []).slice();
    // 防御：'all'/'undefined'/空 均视为不过滤（旧版前端可能把 undefined 序列化为字符串）
    const bizType = String(req.query.biz_type || '');
    const stStatus = String(req.query.status || '');
    if (bizType && bizType !== 'all' && bizType !== 'undefined') rows = rows.filter(r => r.biz_type === bizType);
    if (stStatus && stStatus !== 'all' && stStatus !== 'undefined') rows = rows.filter(r => r.status === stStatus);
    rows.sort((a, b) => b.id - a.id);
    const total = rows.length;
    const list = rows.slice((page - 1) * ps, page * ps).map(r => {
      const u = (db.data.users || []).find(x => x.id === r.user_id) || {};
      const d = (db.data.drivers || []).find(x => x.id === r.driver_id) || {};
      const o = (db.data.orders || []).find(x => x.id === r.order_id) || {};
      return { ...r, txn_id: r.transaction_id, user_phone: u.phone, user_nickname: u.nickname, driver_name: d.name, order_no: o.order_no };
    });
    res.json({ code: 0, message: 'ok', data: { total, list } });
  });

  /** 9. 信用积分查询：某用户历史流水 */
  router.get('/admin/credit/:userId', adminAuthMiddleware, (req, res) => {
    const uid = Number(req.params.userId);
    const list = (db.data.credit_scores || []).filter(c => c.user_id === uid).sort((a, b) => b.id - a.id);
    const user = (db.data.users || []).find(u => u.id === uid);
    const current = list[0]?.balance_after ?? 100;
    res.json({ code: 0, message: 'ok', data: { user: user && { id: user.id, phone: user.phone, nickname: user.nickname }, current_score: current, list } });
  });

  /** 10. 手动调整信用积分（客服申诉/恢复） */
  router.post('/admin/credit/adjust', adminAuthMiddleware, (req, res) => {
    // 字段兼容：amount / delta / change_amount 同义；user_id / userId 同义
    const user_id = req.body?.user_id || req.body?.userId;
    const amount = req.body?.amount ?? req.body?.delta ?? req.body?.change_amount;
    const reason = req.body?.reason || req.body?.remark || '';
    if (!user_id || !amount || Number(amount) === 0) return res.json({ code: 400, message: 'user_id和变动分数(amount)必填且不能为0' });
    const r = helpers.changeCreditScore(Number(user_id), Number(amount), `[管理员${req.admin?.username || 'admin'}手动调整] ${reason || ''}`);
    res.json({ code: 0, message: '积分调整成功', data: r });
  });

  return router;
};
