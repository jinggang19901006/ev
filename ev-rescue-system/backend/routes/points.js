/**
 * 积分与签到路由
 * 用户端（authMiddleware）：
 *  - GET  /api/points/info     签到状态、积分余额、规则、近14日签到记录
 *  - POST /api/points/sign     每日签到（幂等）
 *  - GET  /api/points/records  积分明细分页
 *  - GET  /api/points/quote    抵扣试算（?order_id= 或 ?amount=）
 * 管理员端（adminAuthMiddleware）：
 *  - GET  /api/points/admin/overview 运营总览
 *  - GET  /api/points/admin/accounts 积分账户列表
 *  - GET  /api/points/admin/records  全量积分流水
 *  - POST /api/points/admin/adjust   手动调整积分
 */

const express = require('express');
const points = require('../utils/points');
const db = require('../db');

module.exports = function (authMiddleware, adminAuthMiddleware) {
  const router = express.Router();

  // ---------------- 用户端 ----------------

  router.get('/info', authMiddleware, (req, res) => {
    if (req.user.role !== 'user') {
      return res.json({ code: 403, message: '积分功能仅面向普通用户账号' });
    }
    const info = points.getSignInfo(req.user.id);
    res.json({ code: 0, message: 'ok', data: info });
  });

  router.post('/sign', authMiddleware, (req, res) => {
    if (req.user.role !== 'user') {
      return res.json({ code: 403, message: '积分功能仅面向普通用户账号' });
    }
    const result = points.signToday(req.user.id);
    if (!result.ok) {
      return res.json({ code: 1, message: result.message, data: result });
    }
    res.json({ code: 0, message: `签到成功，获得${result.totalPoints}积分`, data: result });
  });

  router.get('/records', authMiddleware, (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 20));
    const type = String(req.query.change_type || req.query.type || '');
    let rows = (db.data.point_records || []).filter(r => Number(r.user_id) === Number(req.user.id));
    if (type && type !== 'all') rows = rows.filter(r => r.change_type === type);
    rows.sort((a, b) => b.id - a.id);
    const total = rows.length;
    const list = rows.slice((page - 1) * pageSize, page * pageSize);
    res.json({ code: 0, message: 'ok', data: { total, page, pageSize, list } });
  });

  router.get('/quote', authMiddleware, (req, res) => {
    if (req.user.role !== 'user') {
      return res.json({ code: 403, message: '积分功能仅面向普通用户账号' });
    }
    let baseAmount = Number(req.query.amount);
    let order = null;
    if (req.query.order_id) {
      order = (db.data.orders || []).find(o => Number(o.id) === Number(req.query.order_id));
      if (!order) return res.json({ code: 1, message: '订单不存在' });
      if (Number(order.user_id) !== Number(req.user.id)) {
        return res.json({ code: 403, message: '无权操作该订单' });
      }
      const depositPaid = order.deposit_status === 'paid' ? Number(order.deposit_amount || 0) : 0;
      const cardDiscount = Number(order.card_discount_amount || 0);
      baseAmount = Math.max(0, Number(order.total_price || 0) - depositPaid - cardDiscount);
    }
    if (!Number.isFinite(baseAmount) || baseAmount < 0) {
      return res.json({ code: 1, message: '缺少有效的试算金额（amount 或 order_id）' });
    }
    const usePoints = req.query.use_points === undefined ? undefined : Number(req.query.use_points);
    const quote = points.quoteDeduction(req.user.id, baseAmount, usePoints);
    res.json({ code: 0, message: 'ok', data: { ...quote, order_id: order ? order.id : null } });
  });

  // ---------------- 管理员端 ----------------

  router.get('/admin/overview', adminAuthMiddleware, (req, res) => {
    res.json({ code: 0, message: 'ok', data: points.getAdminOverview() });
  });

  router.get('/admin/accounts', adminAuthMiddleware, (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize) || 20));
    const keyword = String(req.query.keyword || '').trim();
    let rows = (db.data.point_accounts || []).slice();
    if (keyword) {
      const matchedUsers = (db.data.users || [])
        .filter(u => String(u.phone || '').includes(keyword) || String(u.nickname || '').includes(keyword) || String(u.openid || '').includes(keyword))
        .map(u => u.id);
      rows = rows.filter(a => matchedUsers.includes(Number(a.user_id)) || String(a.user_id) === keyword);
    }
    rows.sort((a, b) => b.id - a.id);
    const total = rows.length;
    const list = rows.slice((page - 1) * pageSize, pageSize * page).map(a => {
      const user = (db.data.users || []).find(u => Number(u.id) === Number(a.user_id)) || {};
      return {
        ...a,
        user_phone: user.phone || '',
        user_nickname: user.nickname || '',
        user_openid: user.openid || ''
      };
    });
    res.json({ code: 0, message: 'ok', data: { total, page, pageSize, list } });
  });

  router.get('/admin/records', adminAuthMiddleware, (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize) || 30));
    const type = String(req.query.change_type || '');
    const userId = Number(req.query.user_id || 0);
    let rows = (db.data.point_records || []).slice();
    if (type && type !== 'all') rows = rows.filter(r => r.change_type === type);
    if (userId) rows = rows.filter(r => Number(r.user_id) === userId);
    rows.sort((a, b) => b.id - a.id);
    const total = rows.length;
    const list = rows.slice((page - 1) * pageSize, page * pageSize).map(r => {
      const user = (db.data.users || []).find(u => Number(u.id) === Number(r.user_id)) || {};
      const order = (db.data.orders || []).find(o => Number(o.id) === Number(r.related_order_id)) || {};
      return {
        ...r,
        user_phone: user.phone || '',
        user_nickname: user.nickname || '',
        order_no: order.order_no || ''
      };
    });
    res.json({ code: 0, message: 'ok', data: { total, page, pageSize, list } });
  });

  router.post('/admin/adjust', adminAuthMiddleware, (req, res) => {
    const user_id = Number(req.body.user_id || req.body.userId || 0);
    const amount = parseInt(req.body.amount ?? req.body.delta ?? req.body.change_amount, 10);
    const remark = String(req.body.remark || req.body.reason || '');
    const result = points.adminAdjust(user_id, amount, remark, req.admin && req.admin.username);
    if (!result.ok) return res.json({ code: 1, message: result.message });
    res.json({ code: 0, message: '积分调整成功', data: { balance: result.balance, record: result.record } });
  });

  return router;
};
