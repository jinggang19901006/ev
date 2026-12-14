// pages/payment-pay/payment-pay.js
// 需求5：押金/尾款支付页 + 需求4：服务卡抵扣 + 防逃单提示
const api = require('../../utils/api.js');
Page({
  data: {
    orderId: '',
    stage: 'deposit',        // 'deposit' | 'final'（押金 / 尾款）
    summary: null,           // 后端 /summary 返回
    cardList: [],            // 可选服务卡（来自 summary.available_cards）
    selectedCardId: 0,       // 选中的卡
    useCoupon: true,
    // 积分抵扣（服务端 quote 为唯一权威，前端只做开关与展示）
    pointsQuote: null,
    usePoints: false,
    displayFinalAmount: '0.00',
    pointsDeductAmount: '0.00',
    loading: false,
    paying: false,
    escapeHint: '',
    ratingStars: [1, 2, 3, 4, 5],
    selectedRating: 0,
    ratingComment: '',
    submittingRating: false
  },

  async onLoad(opts) {
    opts = opts || {};
    const stage = opts.stage === 'final' ? 'final' : 'deposit';
    // 双兜底：新入口会同时传 id + orderId，其他老入口可能只传其中一个；
    // 禁止 setData({ orderId: undefined }) 引发"Setting data field orderId to undefined invalid"黄色警告
    const oid = (opts.orderId != null && opts.orderId !== '') ? opts.orderId
      : ((opts.id != null && opts.id !== '') ? opts.id : '');
    if (!oid) {
      wx.showToast({ title: '缺少订单号', icon: 'none' });
      this.setData({ stage, orderId: '' });
      setTimeout(() => {
        wx.navigateBack({
          fail: () => {
            wx.switchTab({
              url: '/pages/order-user/order-user',
              fail: () => wx.reLaunch({ url: '/pages/home-user/home-user' })
            });
          }
        });
      }, 1200);
      return;
    }
    this.setData({ orderId: String(oid), stage });
    await this._reload();
  },

  async _reload() {
    if (!this.data.orderId) {
      wx.showToast({ title: '缺少订单号', icon: 'none' });
      return;
    }
    this.setData({ loading: true });
    try {
      const s = await api.payments.summary(this.data.orderId);
      // 兜底：后端旧结构没有 order 对象时，用顶层字段合成（防止渲染空）
      const order = s.order || {
        id: s.order_id, order_no: s.order_no, status: s.status,
        distance_km: s.distance_km || 0,
        time_type: Number(s.is_night)===1 ? 'night' : 'day',
        total_amount: s.total_price || 0, total_price: s.total_price || 0,
        deposit_status: s.deposit_status || 'unpaid',
        payment_status: s.payment_status || 'unpaid',
        escape_flagged: !!s.escape_flagged
      };
      if (!s.order) s.order = order;
      if (s.deposit && s.deposit_ratio == null) {
        s.deposit_ratio = Number(s.deposit.ratio) || 0;
        s.deposit_min = Number(s.deposit.min) || 0;
        s.deposit_amount = Number(s.deposit.should_pay) || Number(s.deposit_amount) || 0;
      }
      if (s.vehicle_size_cn == null && s.order) {
        const map = { small: '小型轿车(A级)', medium: '中型轿车/SUV', large: '大型车(MPV)', '*': '通用车型' };
        s.vehicle_size_cn = map[s.order.vehicle_type] || (s.order.vehicle_type || '未知车型');
      }
      // 兼容旧卡字段
      const cardList = ((s.available_cards || s.cards || [])).map(c => ({
        ...c,
        code: c.code || c.card_no || '',
        name: c.name || (c.price ? `¥${c.price}服务卡` : '服务卡'),
        discount_amount: Number(c.discount_amount != null ? c.discount_amount : c.price) || 0,
        expires_at: c.expires_at || c.expired_at || '长期有效'
      }));
      this.setData({
        summary: s,
        cardList,
        selectedCardId: (cardList.length) ? cardList[0].id : 0,
        selectedRating: Number(order.user_rating || 0),
        ratingComment: order.user_comment || ''
      });
      // 积分抵扣试算（仅尾款阶段、普通用户有 quote 时可用）
      const quote = s.points_quote || null;
      const quoteUsable = Boolean(quote && quote.enabled && Number(quote.usePoints) > 0 && Number(quote.deductAmount) > 0);
      // 已支付订单直接回显实际抵扣；未支付订单默认开启抵扣（用户可手动关闭）
      const alreadyPaid = order.payment_status === 'paid';
      const usedPoints = Number(s.point_used || (order && order.point_used) || 0);
      this.setData({
        pointsQuote: quote,
        usePoints: quoteUsable || (alreadyPaid && usedPoints > 0)
      });
      this._recalcDisplay();
      const hx = (s.order && s.order.escape_flagged) ? 1 : 0;
      const score = s.credit_score;
      if (hx || (score && score < 70)) {
        this.setData({ escapeHint: '您的信用分较低或存在历史未付记录，本次需先完成押金支付后才能进入派单；尾款超时未支付会再次扣减积分' });
      }
    } catch (e) {
      console.error('pay-summary load failed:', e && e.message, e);
      wx.showToast({ title: (e && e.message) || '加载订单失败', icon: 'none' });
    } finally { this.setData({ loading: false }); }
  },

  pickCard(e) {
    this.setData({ selectedCardId: Number(e.currentTarget.dataset.id) }, () => this._recalcDisplay());
  },
  toggleCoupon() {
    this.setData({ useCoupon: !this.data.useCoupon }, () => this._recalcDisplay());
  },

  /**
   * 尾款展示金额重算（仅用于页面预估展示，实际扣款永远以后端 final 接口为准）
   * 口径：尾款基数 - 服务卡抵扣 - 积分抵扣
   */
  _recalcDisplay() {
    const s = this.data.summary;
    if (!s) return;
    const base = Number(s.final_pay_before_card != null ? s.final_pay_before_card : s.final_pay_amount) || 0;
    let cardDiscount = 0;
    if (this.data.stage === 'final' && this.data.useCoupon && this.data.selectedCardId) {
      const card = this.data.cardList.find(c => c.id === this.data.selectedCardId);
      cardDiscount = card ? Number(card.discount_amount || 0) : 0;
    }
    // 已支付订单展示实际发生的积分抵扣；未支付展示试算值
    const order = s.order || {};
    let pointsDeduct = 0;
    if (this.data.stage === 'final') {
      if (order.payment_status === 'paid') {
        pointsDeduct = Number(s.point_discount_amount || order.point_discount_amount || 0);
      } else if (this.data.usePoints && this.data.pointsQuote) {
        pointsDeduct = Number(this.data.pointsQuote.deductAmount || 0);
      }
    }
    const finalAmount = Math.max(0, Math.round((base - cardDiscount - pointsDeduct) * 100) / 100);
    this.setData({
      displayFinalAmount: finalAmount.toFixed(2),
      pointsDeductAmount: pointsDeduct.toFixed(2)
    });
  },

  togglePoints() {
    const quote = this.data.pointsQuote;
    if (!this.data.usePoints && (!quote || !quote.enabled || Number(quote.usePoints) <= 0)) {
      wx.showToast({ title: '当前没有可抵扣的积分', icon: 'none' });
      return;
    }
    this.setData({ usePoints: !this.data.usePoints }, () => this._recalcDisplay());
  },

  // 查看我的订单（order-user 是 tabBar 页，必须 switchTab）
  goOrders() {
    wx.switchTab({
      url: '/pages/order-user/order-user',
      fail: () => wx.reLaunch({ url: '/pages/home-user/home-user' })
    });
  },

  // 调起微信收银台（Promise 化）；用户取消或失败会 reject
  invokeWxPay(params) {
    return new Promise((resolve, reject) => {
      wx.requestPayment({
        timeStamp: params.timeStamp,
        nonceStr: params.nonceStr,
        package: params.package,
        signType: params.signType || 'RSA',
        paySign: params.paySign,
        success: resolve,
        fail: reject
      });
    });
  },

  // 支付前补绑 openid：短信注册的用户从未微信登录，JSAPI 支付必须先拿 openid
  async ensureOpenid() {
    const code = await new Promise((resolve) => {
      wx.login({ success: r => resolve(r.code || ''), fail: () => resolve('') });
    });
    if (!code) throw new Error('微信授权失败，请稍后重试');
    await api.payments.bindOpenid(code);
  },

  // 统一处理支付接口返回：需要拉起收银台则 requestPayment，成功后主动对账
  // 返回 true 表示支付链路完成（含免拉起场景），false 表示用户取消/失败
  async handlePayResult(r) {
    if (r && r.payment_params && r.need_wx_pay) {
      try {
        await this.invokeWxPay(r.payment_params);
      } catch (e) {
        const msg = (e && e.errMsg) || '';
        if (/cancel/i.test(msg)) {
          wx.showToast({ title: '已取消支付', icon: 'none' });
        } else {
          wx.showToast({ title: '支付失败，请稍后重试', icon: 'none' });
        }
        return false;
      }
      // 主动对账：即使微信回调延迟/丢失，也能凭查询接口把订单置为已支付
      try { await api.payments.syncOrder(this.data.orderId); } catch (e) {}
    }
    return true;
  },

  // 押金支付（未付押金不进入派单，防逃单第一道防线）
  async payDeposit() {
    if (this.data.paying) return;
    // 前置幂等：押金已付直接提示，不发请求
    const o = this.data.summary && this.data.summary.order;
    if (o && o.deposit_status === 'paid') {
      wx.showToast({ title: '押金已支付，无需重复支付', icon: 'none' });
      return;
    }
    this.setData({ paying: true });
    try {
      let r;
      try {
        r = await api.payments.payDeposit(this.data.orderId, 'wechat');
      } catch (e) {
        // 账号缺 openid → 补绑后重试一次
        if (e && e.data && e.data.need_bind_openid) {
          await this.ensureOpenid();
          r = await api.payments.payDeposit(this.data.orderId, 'wechat');
        } else {
          throw e;
        }
      }
      const paid = await this.handlePayResult(r);
      if (!paid) return;
      if (r && r.already_paid) {
        wx.showToast({ title: '押金已支付，无需重复支付', icon: 'none' });
      } else {
        wx.showToast({ title: '押金支付成功，进入派单', icon: 'success' });
      }
      // 刷新摘要：页面切换为"押金已支付"态，杜绝重复支付入口
      await this._reload();
      setTimeout(() => wx.navigateBack({ fail: () => {} }), 1200);
    } catch (e) {
      // 若提示信用不足 跳信用页（其余错误 request 层已 Toast）
      if (e.message && /信用|积分|低于/.test(e.message)) {
        setTimeout(() => wx.navigateTo({ url: '/pages/credit/credit' }), 700);
      }
    } finally { this.setData({ paying: false }); }
  },

  // 尾款支付（完成服务后24h内支付；超时会被扣信用分）
  async payFinal() {
    if (this.data.paying) return;
    // 前置幂等：尾款已结清直接提示
    const o = this.data.summary && this.data.summary.order;
    if (o && o.payment_status === 'paid') {
      wx.showToast({ title: '订单已结清，无需重复支付', icon: 'none' });
      return;
    }
    this.setData({ paying: true });
    try {
      const useCard = this.data.stage === 'final' && this.data.useCoupon;
      const usePoints = this.data.stage === 'final' && this.data.usePoints;
      const body = {
        card_id: useCard ? (this.data.selectedCardId || null) : null,
        use_points: usePoints && this.data.pointsQuote ? Number(this.data.pointsQuote.usePoints) : 0
      };
      let r;
      try {
        r = await api.payments.payFinal(this.data.orderId, body);
      } catch (e) {
        if (e && e.data && e.data.need_bind_openid) {
          await this.ensureOpenid();
          r = await api.payments.payFinal(this.data.orderId, body);
        } else {
          throw e;
        }
      }
      const paid = await this.handlePayResult(r);
      if (!paid) return;
      if (r && r.already_paid) {
        wx.showToast({ title: '订单已结清，无需重复支付', icon: 'none' });
      } else {
        wx.showToast({ title: r && r.need_wx_pay ? '支付成功，司机收入已结算' : '确认成功，司机收入已结算', icon: 'none' });
      }
      await this._reload();
      setTimeout(() => {
        wx.pageScrollTo({ selector: '#ratingSection', duration: 300 });
      }, 300);
    } catch (e) {} finally { this.setData({ paying: false }); }
  },

  selectRating(e) {
    if (this.data.summary && this.data.summary.order && this.data.summary.order.user_rating) return;
    this.setData({ selectedRating: Number(e.currentTarget.dataset.rating) || 0 });
  },

  onRatingComment(e) {
    this.setData({ ratingComment: String(e.detail.value || '').slice(0, 200) });
  },

  async submitRating() {
    if (this.data.submittingRating) return;
    if (!this.data.selectedRating) {
      wx.showToast({ title: '请选择1到5星评分', icon: 'none' });
      return;
    }
    this.setData({ submittingRating: true });
    try {
      const result = await api.orders.rate(
        this.data.orderId,
        this.data.selectedRating,
        this.data.ratingComment
      );
      this.setData({
        'summary.order.user_rating': result.rating || this.data.selectedRating,
        'summary.order.user_comment': result.comment || this.data.ratingComment
      });
      wx.showToast({ title: '评价已提交', icon: 'success' });
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '评价提交失败', icon: 'none' });
    } finally {
      this.setData({ submittingRating: false });
    }
  }
});
