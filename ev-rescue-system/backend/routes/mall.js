/**
 * 商城模块路由
 * 开关：KV mall_enabled = '1' 时前端展示商城；关闭后用户端接口统一拒绝，管理端仍可维护数据。
 *
 * 用户端（authMiddleware，role=user）：
 *   GET    /mall/enabled                 商城开关（公开）
 *   GET    /mall/products                在售商品分页/搜索/分类
 *   GET    /mall/categories              在售商品分类集合
 *   GET    /mall/products/:id            商品详情
 *   GET    /mall/addresses               收货地址列表
 *   POST   /mall/addresses               新增地址
 *   PUT    /mall/addresses/:id           编辑地址
 *   DELETE /mall/addresses/:id           删除地址
 *   POST   /mall/addresses/:id/default   设默认地址
 *   POST   /mall/orders                  创建订单（服务端算价+库存校验+扣库存）
 *   GET    /mall/orders                  我的订单（状态筛选）
 *   GET    /mall/orders/:id              订单详情
 *   POST   /mall/orders/:id/cancel       取消待付款订单（回库）
 *   POST   /mall/orders/:id/confirm      确认收货
 *   POST   /mall/orders/:id/pay          支付（mock 联调 / wechat 真实 JSAPI）
 *   POST   /mall/orders/:id/sync         主动对账（防回调延迟）
 *   POST   /mall/pay/wechat/notify       微信支付回调（rawBody 验签）
 *
 * 管理端（adminAuthMiddleware）：
 *   POST   /mall/admin/upload            商品图片上传
 *   GET    /mall/admin/products          全部商品（含下架）
 *   POST   /mall/admin/products          新建商品
 *   PUT    /mall/admin/products/:id      编辑商品（含详情）
 *   POST   /mall/admin/products/:id/status 上下架
 *   DELETE /mall/admin/products/:id      删除商品
 *   GET    /mall/admin/orders            全部订单（筛选）
 *   GET    /mall/admin/orders/:id        订单详情
 *   POST   /mall/admin/orders/:id/ship   发货
 *   GET    /mall/admin/stats             商城运营统计
 */

const express = require('express');
const db = require('../db');
const time = require('../utils/time');
const wechatpay = require('../utils/wechatpay');
const helpers = require('../utils/helpers');

// 订单状态机（中文文案前后端统一，避免小程序端散落硬编码）
const STATUS_TEXT = {
  pending_pay: '待付款',
  paid: '待发货',
  shipped: '待收货',
  completed: '已完成',
  cancelled: '已取消'
};

module.exports = function (authMiddleware, adminAuthMiddleware, upload) {
  const router = express.Router();

  const isMallEnabled = () => db.getConfig('mall_enabled', '0') === '1';

  function guardEnabled(req, res, next) {
    if (!isMallEnabled()) {
      return res.json({ code: 1, message: '商城暂未开放，敬请期待' });
    }
    next();
  }

  function requireUser(req, res) {
    if (req.user.role !== 'user') {
      res.json({ code: 403, message: '商城功能仅面向普通用户账号' });
      return false;
    }
    return true;
  }

  function round2(n) {
    return Math.round(Number(n || 0) * 100) / 100;
  }

  function genOrderNo() {
    const d = new Date();
    const pad = (x) => String(x).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    return 'M' + stamp + Math.floor(1000 + Math.random() * 9000);
  }

  // 商品输出：管理端可见全部字段；用户端仅返回在售商品
  function presentProduct(p) {
    return {
      ...p,
      images: Array.isArray(p.images) ? p.images : (p.cover ? [p.cover] : [])
    };
  }

  function presentOrder(o) {
    return { ...o, status_text: STATUS_TEXT[o.status] || o.status };
  }

  // 商城微信支付回调地址：与救援回调同域名，零配置派生；可用 WXPAY_MALL_NOTIFY_URL 覆盖
  function getMallNotifyUrl() {
    if (process.env.WXPAY_MALL_NOTIFY_URL) return process.env.WXPAY_MALL_NOTIFY_URL;
    const base = wechatpay.getConfig().notifyUrl || '';
    return base.replace('/api/payments/wechat/notify', '/api/mall/pay/wechat/notify');
  }

  function resolveUserOpenid(userId) {
    const u = (db.data.users || []).find(x => Number(x.id) === Number(userId));
    if (u && u.openid) return u.openid;
    const acc = (db.data.unified_accounts || []).find(
      a => Number(a.user_id) === Number(userId) && a.wx_openid
    );
    return acc ? acc.wx_openid : '';
  }

  // ============================================================
  // 用户端 — 公开/商品
  // ============================================================

  router.get('/enabled', (req, res) => {
    res.json({ code: 0, message: 'ok', data: { enabled: isMallEnabled() } });
  });

  router.get('/products', guardEnabled, (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(50, Math.max(1, Number(req.query.pageSize) || 20));
    const keyword = String(req.query.keyword || '').trim();
    const category = String(req.query.category || '').trim();
    let rows = (db.data.mall_products || []).filter(p => p.status === 'on');
    if (keyword) {
      rows = rows.filter(p => String(p.name || '').includes(keyword) || String(p.description || '').includes(keyword));
    }
    if (category) rows = rows.filter(p => p.category === category);
    rows.sort((a, b) => (Number(b.sort || 0) - Number(a.sort || 0)) || (b.id - a.id));
    const total = rows.length;
    const list = rows.slice((page - 1) * pageSize, page * pageSize).map(presentProduct);
    res.json({ code: 0, message: 'ok', data: { total, page, pageSize, list } });
  });

  router.get('/categories', guardEnabled, (req, res) => {
    const set = new Set();
    (db.data.mall_products || [])
      .filter(p => p.status === 'on' && p.category)
      .forEach(p => set.add(p.category));
    res.json({ code: 0, message: 'ok', data: Array.from(set) });
  });

  router.get('/products/:id', guardEnabled, (req, res) => {
    const p = (db.data.mall_products || []).find(x => Number(x.id) === Number(req.params.id));
    if (!p || p.status !== 'on') return res.json({ code: 1, message: '商品不存在或已下架' });
    res.json({ code: 0, message: 'ok', data: presentProduct(p) });
  });

  // ============================================================
  // 用户端 — 收货地址
  // ============================================================

  router.get('/addresses', authMiddleware, guardEnabled, (req, res) => {
    if (!requireUser(req, res)) return;
    const list = (db.data.mall_addresses || [])
      .filter(a => Number(a.user_id) === Number(req.user.id))
      .sort((a, b) => Number(b.is_default || 0) - Number(a.is_default || 0) || b.id - a.id);
    res.json({ code: 0, message: 'ok', data: list });
  });

  router.post('/addresses', authMiddleware, guardEnabled, (req, res) => {
    if (!requireUser(req, res)) return;
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const phone = String(body.phone || '').trim();
    const detail = String(body.detail || '').trim();
    if (!name || !phone || !detail) {
      return res.json({ code: 1, message: '请完整填写收货人、手机号和详细地址' });
    }
    if (!/^1\d{10}$/.test(phone)) {
      return res.json({ code: 1, message: '收货人手机号格式不正确' });
    }
    const table = db.data.mall_addresses;
    const isFirst = !table.some(a => Number(a.user_id) === Number(req.user.id));
    if (body.is_default || isFirst) {
      table.forEach(a => { if (Number(a.user_id) === Number(req.user.id)) a.is_default = 0; });
    }
    const row = {
      id: db.nextId('mall_addresses'),
      user_id: req.user.id,
      name,
      phone,
      province: String(body.province || '').trim(),
      city: String(body.city || '').trim(),
      district: String(body.district || '').trim(),
      detail,
      is_default: (body.is_default || isFirst) ? 1 : 0,
      created_at: time.now(),
      updated_at: time.now()
    };
    table.push(row);
    db.save();
    res.json({ code: 0, message: '地址已添加', data: row });
  });

  router.put('/addresses/:id', authMiddleware, guardEnabled, (req, res) => {
    if (!requireUser(req, res)) return;
    const row = (db.data.mall_addresses || []).find(
      a => Number(a.id) === Number(req.params.id) && Number(a.user_id) === Number(req.user.id)
    );
    if (!row) return res.json({ code: 1, message: '地址不存在' });
    const body = req.body || {};
    if (body.phone && !/^1\d{10}$/.test(String(body.phone))) {
      return res.json({ code: 1, message: '收货人手机号格式不正确' });
    }
    ['name', 'phone', 'province', 'city', 'district', 'detail'].forEach(k => {
      if (body[k] !== undefined) row[k] = String(body[k]).trim();
    });
    if (!row.name || !row.phone || !row.detail) {
      return res.json({ code: 1, message: '请完整填写收货人、手机号和详细地址' });
    }
    if (body.is_default) {
      db.data.mall_addresses.forEach(a => { if (Number(a.user_id) === Number(req.user.id)) a.is_default = 0; });
      row.is_default = 1;
    }
    row.updated_at = time.now();
    db.save();
    res.json({ code: 0, message: '地址已更新', data: row });
  });

  router.delete('/addresses/:id', authMiddleware, guardEnabled, (req, res) => {
    if (!requireUser(req, res)) return;
    const table = db.data.mall_addresses;
    const idx = table.findIndex(
      a => Number(a.id) === Number(req.params.id) && Number(a.user_id) === Number(req.user.id)
    );
    if (idx < 0) return res.json({ code: 1, message: '地址不存在' });
    table.splice(idx, 1);
    db.save();
    res.json({ code: 0, message: '地址已删除' });
  });

  router.post('/addresses/:id/default', authMiddleware, guardEnabled, (req, res) => {
    if (!requireUser(req, res)) return;
    const row = (db.data.mall_addresses || []).find(
      a => Number(a.id) === Number(req.params.id) && Number(a.user_id) === Number(req.user.id)
    );
    if (!row) return res.json({ code: 1, message: '地址不存在' });
    db.data.mall_addresses.forEach(a => { if (Number(a.user_id) === Number(req.user.id)) a.is_default = 0; });
    row.is_default = 1;
    db.save();
    res.json({ code: 0, message: '已设为默认地址', data: row });
  });

  // ============================================================
  // 用户端 — 订单
  // ============================================================

  router.post('/orders', authMiddleware, guardEnabled, (req, res) => {
    if (!requireUser(req, res)) return;
    const body = req.body || {};
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) return res.json({ code: 1, message: '请选择要购买的商品' });

    const addressId = Number(body.address_id || 0);
    const address = (db.data.mall_addresses || []).find(
      a => Number(a.id) === addressId && Number(a.user_id) === Number(req.user.id)
    );
    if (!address) return res.json({ code: 1, message: '请选择有效的收货地址' });

    // 服务端算价：价格、库存一律以数据库为准，不信前端传入金额
    const snapshots = [];
    let goodsAmount = 0;
    let freight = 0;
    for (const it of items) {
      const productId = Number(it.product_id);
      const quantity = Math.max(1, Number(it.quantity) || 1);
      const product = (db.data.mall_products || []).find(p => Number(p.id) === productId);
      if (!product || product.status !== 'on') {
        return res.json({ code: 1, message: '商品不存在或已下架' });
      }
      if (Number(product.stock || 0) < quantity) {
        return res.json({ code: 1, message: `「${product.name}」库存不足（剩余${product.stock || 0}件）` });
      }
      const lineAmount = round2(product.price * quantity);
      goodsAmount = round2(goodsAmount + lineAmount);
      freight = Math.max(freight, Number(product.freight || 0));
      snapshots.push({
        product_id: product.id,
        name: product.name,
        cover: product.cover || '',
        price: Number(product.price),
        quantity,
        line_amount: lineAmount
      });
    }

    // 扣库存（取消订单时回库）
    for (const it of items) {
      const product = (db.data.mall_products || []).find(p => Number(p.id) === Number(it.product_id));
      const quantity = Math.max(1, Number(it.quantity) || 1);
      product.stock = Number(product.stock || 0) - quantity;
    }

    const order = {
      id: db.nextId('mall_orders'),
      order_no: genOrderNo(),
      user_id: req.user.id,
      items: snapshots,
      goods_amount: goodsAmount,
      freight: round2(freight),
      pay_amount: round2(goodsAmount + freight),
      status: 'pending_pay',
      remark: String(body.remark || '').slice(0, 200),
      receiver: {
        name: address.name,
        phone: address.phone,
        province: address.province,
        city: address.city,
        district: address.district,
        detail: address.detail
      },
      pay_type: '',
      pay_time: null,
      prepay_id: '',
      shipping_company: '',
      tracking_no: '',
      ship_time: null,
      complete_time: null,
      cancel_reason: '',
      created_at: time.now(),
      updated_at: time.now()
    };
    db.data.mall_orders.push(order);
    db.save();
    res.json({ code: 0, message: '订单已创建，请尽快支付', data: presentOrder(order) });
  });

  router.get('/orders', authMiddleware, guardEnabled, (req, res) => {
    if (!requireUser(req, res)) return;
    const status = String(req.query.status || '').trim();
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(50, Math.max(1, Number(req.query.pageSize) || 20));
    let rows = (db.data.mall_orders || []).filter(o => Number(o.user_id) === Number(req.user.id));
    if (status && status !== 'all') rows = rows.filter(o => o.status === status);
    rows.sort((a, b) => b.id - a.id);
    const total = rows.length;
    const list = rows.slice((page - 1) * pageSize, page * pageSize).map(presentOrder);
    res.json({ code: 0, message: 'ok', data: { total, page, pageSize, list } });
  });

  router.get('/orders/:id', authMiddleware, guardEnabled, (req, res) => {
    if (!requireUser(req, res)) return;
    const order = (db.data.mall_orders || []).find(
      o => Number(o.id) === Number(req.params.id) && Number(o.user_id) === Number(req.user.id)
    );
    if (!order) return res.json({ code: 1, message: '订单不存在' });
    res.json({ code: 0, message: 'ok', data: presentOrder(order) });
  });

  // 待付款订单取消：回补库存与销量
  router.post('/orders/:id/cancel', authMiddleware, guardEnabled, (req, res) => {
    if (!requireUser(req, res)) return;
    const order = (db.data.mall_orders || []).find(
      o => Number(o.id) === Number(req.params.id) && Number(o.user_id) === Number(req.user.id)
    );
    if (!order) return res.json({ code: 1, message: '订单不存在' });
    if (order.status !== 'pending_pay') {
      return res.json({ code: 1, message: '仅待付款订单可取消，其他状态请联系客服' });
    }
    for (const it of order.items || []) {
      const product = (db.data.mall_products || []).find(p => Number(p.id) === Number(it.product_id));
      if (product) {
        product.stock = Number(product.stock || 0) + Number(it.quantity);
        product.sales = Math.max(0, Number(product.sales || 0) - Number(it.quantity));
      }
    }
    order.status = 'cancelled';
    order.cancel_reason = String((req.body || {}).reason || '用户主动取消');
    order.updated_at = time.now();
    db.save();
    res.json({ code: 0, message: '订单已取消', data: presentOrder(order) });
  });

  router.post('/orders/:id/confirm', authMiddleware, guardEnabled, (req, res) => {
    if (!requireUser(req, res)) return;
    const order = (db.data.mall_orders || []).find(
      o => Number(o.id) === Number(req.params.id) && Number(o.user_id) === Number(req.user.id)
    );
    if (!order) return res.json({ code: 1, message: '订单不存在' });
    if (order.status !== 'shipped') {
      return res.json({ code: 1, message: '仅已发货订单可确认收货' });
    }
    order.status = 'completed';
    order.complete_time = time.now();
    order.updated_at = time.now();
    db.save();
    res.json({ code: 0, message: '已确认收货，感谢您的购买', data: presentOrder(order) });
  });

  // 支付：mock=本地联调直接落账；wechat=真实 JSAPI，返回小程序调起参数
  router.post('/orders/:id/pay', authMiddleware, guardEnabled, async (req, res) => {
    if (!requireUser(req, res)) return;
    const order = (db.data.mall_orders || []).find(
      o => Number(o.id) === Number(req.params.id) && Number(o.user_id) === Number(req.user.id)
    );
    if (!order) return res.json({ code: 1, message: '订单不存在' });
    if (order.status !== 'pending_pay') {
      return res.json({ code: 1, message: `当前状态（${STATUS_TEXT[order.status]}）不可支付` });
    }
    const mode = String((req.body || {}).mode || 'wechat');

    if (mode === 'mock') {
      // 生产环境硬拦截模拟支付：仅 SMS_MODE=dev 联调可用
      if (helpers.getSmsMode() !== 'dev') {
        return res.status(400).json({ code: 400, message: '生产环境不支持模拟支付，请使用微信支付' });
      }
      order.status = 'paid';
      order.pay_type = 'mock';
      order.pay_time = time.now();
      order.updated_at = time.now();
      for (const it of order.items || []) {
        const product = (db.data.mall_products || []).find(p => Number(p.id) === Number(it.product_id));
        if (product) product.sales = Number(product.sales || 0) + Number(it.quantity);
      }
      db.save();
      return res.json({ code: 0, message: '【模拟】支付成功', data: { mode: 'mock', ...presentOrder(order) } });
    }

    // 真实微信支付
    if (!wechatpay.isConfigured()) {
      return res.status(400).json({ code: 400, message: '微信支付尚未配置，请联系管理员或稍后再试' });
    }
    const openid = resolveUserOpenid(req.user.id);
    if (!openid) {
      return res.status(400).json({
        code: 400,
        message: '尚未绑定微信身份，请先完成微信授权',
        data: { need_bind_openid: true }
      });
    }
    let created;
    try {
      created = await wechatpay.createJsapiOrder({
        outTradeNo: order.order_no,
        description: `汇援商城-${(order.items[0] && order.items[0].name) || '商品'}`,
        amountFen: Math.round(order.pay_amount * 100),
        openid,
        attach: `mall:${order.id}`,
        notifyUrl: getMallNotifyUrl()
      });
    } catch (e) {
      return res.status(400).json({ code: 400, message: '微信支付下单失败：' + (e.message || '未知错误') });
    }
    order.pay_type = 'wechat';
    order.prepay_id = created.prepayId;
    order.payment_params = created.paymentParams;
    order.updated_at = time.now();
    db.save();
    res.json({
      code: 0,
      message: '已发起微信支付，请完成支付',
      data: { mode: 'wechat', need_wx_pay: true, payment_params: created.paymentParams, ...presentOrder(order) }
    });
  });

  // 主动对账：回调延迟/丢失时由前端支付成功后触发
  router.post('/orders/:id/sync', authMiddleware, guardEnabled, async (req, res) => {
    if (!requireUser(req, res)) return;
    const order = (db.data.mall_orders || []).find(
      o => Number(o.id) === Number(req.params.id) && Number(o.user_id) === Number(req.user.id)
    );
    if (!order) return res.json({ code: 1, message: '订单不存在' });
    if (order.status !== 'pending_pay' || !order.prepay_id) {
      return res.json({ code: 0, message: 'ok', data: presentOrder(order) });
    }
    try {
      const wx = await wechatpay.queryOrderByOutTradeNo(order.order_no);
      if (wx && wx.trade_state === 'SUCCESS') {
        markOrderPaid(order, 'wechat');
        db.save();
      }
    } catch (e) {
      return res.json({ code: 1, message: '对账失败：' + (e.message || '未知错误'), data: presentOrder(order) });
    }
    res.json({ code: 0, message: 'ok', data: presentOrder(order) });
  });

  function markOrderPaid(order, payType) {
    if (order.status !== 'pending_pay') return;
    order.status = 'paid';
    order.pay_type = payType;
    order.pay_time = time.now();
    order.updated_at = time.now();
    for (const it of order.items || []) {
      const product = (db.data.mall_products || []).find(p => Number(p.id) === Number(it.product_id));
      if (product) product.sales = Number(product.sales || 0) + Number(it.quantity);
    }
  }

  // 微信支付回调（server.js 已对该路径挂 express.raw，req.body 为 Buffer）
  router.post('/pay/wechat/notify', async (req, res) => {
    const fail = (message) => res.status(401).json({ code: 'FAIL', message });
    let rawBody = req.body;
    if (Buffer.isBuffer(rawBody)) {
      // 正常路径
    } else if (rawBody && typeof rawBody === 'object') {
      rawBody = Buffer.from(JSON.stringify(rawBody), 'utf8');
    } else {
      rawBody = Buffer.from(String(rawBody || ''), 'utf8');
    }
    let resource;
    try {
      resource = await wechatpay.parseNotify(req.headers, rawBody);
    } catch (e) {
      return fail(e.message || '回调验签失败');
    }
    const order = (db.data.mall_orders || []).find(o => o.order_no === resource.out_trade_no);
    // 找不到订单也回 SUCCESS，避免微信持续重试造成无效流量
    if (!order) return res.json({ code: 'SUCCESS', message: '成功' });
    if (resource.trade_state === 'SUCCESS') {
      markOrderPaid(order, 'wechat');
      db.save();
    }
    res.json({ code: 'SUCCESS', message: '成功' });
  });

  // ============================================================
  // 管理端 — 图片上传
  // ============================================================

  router.post('/admin/upload', adminAuthMiddleware, upload.single('photo'), async (req, res, next) => {
    if (!req.file) return res.json({ code: 1, message: '请选择要上传的图片' });
    try {
      let url;
      if (req.file.buffer) {
        const cloudbase = require('../cloudbase');
        const uploaded = await cloudbase.uploadBuffer(req.file.buffer, req.file.originalname);
        url = uploaded.fileID;
      } else {
        url = `/uploads/${req.file.filename}`;
      }
      res.json({ code: 0, message: '上传成功', data: { url } });
    } catch (error) {
      next(error);
    }
  });

  // ============================================================
  // 管理端 — 商品管理
  // ============================================================

  router.get('/admin/products', adminAuthMiddleware, (req, res) => {
    const keyword = String(req.query.keyword || '').trim();
    const status = String(req.query.status || '').trim();
    const category = String(req.query.category || '').trim();
    let rows = (db.data.mall_products || []).slice();
    if (keyword) rows = rows.filter(p => String(p.name || '').includes(keyword));
    if (status && status !== 'all') rows = rows.filter(p => p.status === status);
    if (category) rows = rows.filter(p => p.category === category);
    rows.sort((a, b) => (Number(b.sort || 0) - Number(a.sort || 0)) || (b.id - a.id));
    res.json({ code: 0, message: 'ok', data: { total: rows.length, list: rows.map(presentProduct) } });
  });

  function readProductBody(body) {
    const name = String(body.name || '').trim();
    const price = Number(body.price);
    if (!name) return { error: '商品名称不能为空' };
    if (!Number.isFinite(price) || price < 0) return { error: '商品价格不合法' };
    const stock = Math.max(0, parseInt(body.stock, 10) || 0);
    const images = Array.isArray(body.images)
      ? body.images.map(String).filter(Boolean)
      : String(body.images || '').split(',').map(s => s.trim()).filter(Boolean);
    return {
      payload: {
        name,
        category: String(body.category || '').trim(),
        description: String(body.description || '').trim(),
        detail: String(body.detail || '').trim(),
        cover: String(body.cover || images[0] || '').trim(),
        images,
        price: round2(price),
        original_price: round2(Math.max(0, Number(body.original_price) || 0)),
        freight: round2(Math.max(0, Number(body.freight) || 0)),
        stock,
        sort: parseInt(body.sort, 10) || 0,
        status: body.status === 'off' ? 'off' : 'on'
      }
    };
  }

  router.post('/admin/products', adminAuthMiddleware, (req, res) => {
    const { payload, error } = readProductBody(req.body || {});
    if (error) return res.json({ code: 1, message: error });
    const row = {
      id: db.nextId('mall_products'),
      ...payload,
      sales: 0,
      created_at: time.now(),
      updated_at: time.now()
    };
    db.data.mall_products.push(row);
    db.save();
    res.json({ code: 0, message: '商品已创建', data: presentProduct(row) });
  });

  router.put('/admin/products/:id', adminAuthMiddleware, (req, res) => {
    const row = (db.data.mall_products || []).find(p => Number(p.id) === Number(req.params.id));
    if (!row) return res.json({ code: 1, message: '商品不存在' });
    const { payload, error } = readProductBody(req.body || {});
    if (error) return res.json({ code: 1, message: error });
    Object.assign(row, payload, { updated_at: time.now() });
    db.save();
    res.json({ code: 0, message: '商品已更新', data: presentProduct(row) });
  });

  router.post('/admin/products/:id/status', adminAuthMiddleware, (req, res) => {
    const row = (db.data.mall_products || []).find(p => Number(p.id) === Number(req.params.id));
    if (!row) return res.json({ code: 1, message: '商品不存在' });
    const status = String((req.body || {}).status || '') === 'off' ? 'off' : 'on';
    row.status = status;
    row.updated_at = time.now();
    db.save();
    res.json({ code: 0, message: status === 'on' ? '商品已上架' : '商品已下架', data: presentProduct(row) });
  });

  router.delete('/admin/products/:id', adminAuthMiddleware, (req, res) => {
    const table = db.data.mall_products;
    const idx = table.findIndex(p => Number(p.id) === Number(req.params.id));
    if (idx < 0) return res.json({ code: 1, message: '商品不存在' });
    table.splice(idx, 1);
    db.save();
    res.json({ code: 0, message: '商品已删除' });
  });

  // ============================================================
  // 管理端 — 订单与发货
  // ============================================================

  router.get('/admin/orders', adminAuthMiddleware, (req, res) => {
    const status = String(req.query.status || '').trim();
    const keyword = String(req.query.keyword || '').trim();
    let rows = (db.data.mall_orders || []).slice();
    if (status && status !== 'all') rows = rows.filter(o => o.status === status);
    if (keyword) {
      rows = rows.filter(o =>
        String(o.order_no || '').includes(keyword) ||
        String(o.receiver && o.receiver.name || '').includes(keyword) ||
        String(o.receiver && o.receiver.phone || '').includes(keyword)
      );
    }
    rows.sort((a, b) => b.id - a.id);
    // 附带用户手机号，便于客服联系
    const list = rows.map(o => {
      const u = (db.data.users || []).find(x => Number(x.id) === Number(o.user_id));
      return presentOrder({ ...o, user_phone: u ? u.phone : '', user_nickname: u ? u.nickname : '' });
    });
    res.json({ code: 0, message: 'ok', data: { total: list.length, list } });
  });

  router.get('/admin/orders/:id', adminAuthMiddleware, (req, res) => {
    const order = (db.data.mall_orders || []).find(o => Number(o.id) === Number(req.params.id));
    if (!order) return res.json({ code: 1, message: '订单不存在' });
    const u = (db.data.users || []).find(x => Number(x.id) === Number(order.user_id));
    res.json({
      code: 0,
      message: 'ok',
      data: presentOrder({ ...order, user_phone: u ? u.phone : '', user_nickname: u ? u.nickname : '' })
    });
  });

  router.post('/admin/orders/:id/ship', adminAuthMiddleware, (req, res) => {
    const order = (db.data.mall_orders || []).find(o => Number(o.id) === Number(req.params.id));
    if (!order) return res.json({ code: 1, message: '订单不存在' });
    if (order.status !== 'paid') {
      return res.json({ code: 1, message: `仅待发货订单可发货（当前：${STATUS_TEXT[order.status]}）` });
    }
    const body = req.body || {};
    const trackingNo = String(body.tracking_no || '').trim();
    if (!trackingNo) return res.json({ code: 1, message: '请填写物流单号' });
    order.shipping_company = String(body.shipping_company || '').trim();
    order.tracking_no = trackingNo;
    order.ship_time = time.now();
    order.status = 'shipped';
    order.updated_at = time.now();
    db.save();
    res.json({ code: 0, message: '发货成功', data: presentOrder(order) });
  });

  router.get('/admin/stats', adminAuthMiddleware, (req, res) => {
    const orders = db.data.mall_orders || [];
    const products = db.data.mall_products || [];
    const countBy = (status) => orders.filter(o => o.status === status).length;
    const paidOrders = orders.filter(o => ['paid', 'shipped', 'completed'].includes(o.status));
    const revenue = round2(paidOrders.reduce((sum, o) => sum + Number(o.pay_amount || 0), 0));
    res.json({
      code: 0,
      message: 'ok',
      data: {
        product_total: products.length,
        on_shelf: products.filter(p => p.status === 'on').length,
        off_shelf: products.filter(p => p.status === 'off').length,
        order_total: orders.length,
        pending_pay: countBy('pending_pay'),
        pending_ship: countBy('paid'),
        shipped: countBy('shipped'),
        completed: countBy('completed'),
        cancelled: countBy('cancelled'),
        revenue
      }
    });
  });

  return router;
};
