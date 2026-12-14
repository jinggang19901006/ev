// pages/mall/mall-order-detail/mall-order-detail.js
const api = require('../../../utils/api.js')
const mallPay = require('../../../utils/mall-pay.js')

const STATUS_TIP = {
  pending_pay: '请尽快完成支付',
  paid: '商家正在准备发货，请耐心等待',
  shipped: '商品已发出，收到货后请确认收货',
  completed: '订单已完成，感谢您的购买',
  cancelled: '订单已取消'
}

Page({
  data: {
    id: 0,
    order: null,
    regionText: '',
    statusTip: ''
  },

  onLoad(options) {
    this.setData({ id: Number(options.id || 0) })
    this.loadOrder()
  },

  async loadOrder() {
    try {
      const o = await api.mall.orderDetail(this.data.id)
      const r = o.receiver || {}
      const order = {
        ...o,
        payText: Number(o.pay_amount).toFixed(2),
        goodsText: Number(o.goods_amount).toFixed(2),
        freightText: Number(o.freight || 0).toFixed(2),
        items: (o.items || []).map(g => ({
          ...g,
          coverUrl: api.resolveImageUrl(g.cover || ''),
          priceText: Number(g.price).toFixed(2)
        }))
      }
      this.setData({
        order,
        regionText: [r.province, r.city, r.district].filter(Boolean).join(' '),
        statusTip: STATUS_TIP[o.status] || ''
      })
    } catch (e) {
      wx.showToast({ title: e.message || '加载失败', icon: 'none' })
    }
  },

  onPay() {
    mallPay.payMallOrder(this.data.id)
      .then(() => {
        wx.showToast({ title: '支付成功', icon: 'success' })
        this.loadOrder()
      })
      .catch(err => {
        if (err && err.cancelled) return
        wx.showToast({ title: err.message || '支付失败', icon: 'none' })
      })
  },

  onCancel() {
    wx.showModal({
      title: '取消订单',
      content: '确定取消该订单吗？库存将自动释放',
      success: async (r) => {
        if (!r.confirm) return
        try {
          await api.mall.cancelOrder(this.data.id, '用户主动取消')
          wx.showToast({ title: '订单已取消', icon: 'success' })
          this.loadOrder()
        } catch (err) {
          wx.showToast({ title: err.message || '操作失败', icon: 'none' })
        }
      }
    })
  },

  onConfirm() {
    wx.showModal({
      title: '确认收货',
      content: '请确认已收到商品',
      success: async (r) => {
        if (!r.confirm) return
        try {
          await api.mall.confirmOrder(this.data.id)
          wx.showToast({ title: '已确认收货', icon: 'success' })
          this.loadOrder()
        } catch (err) {
          wx.showToast({ title: err.message || '操作失败', icon: 'none' })
        }
      }
    })
  },

  copyTracking() {
    const no = this.data.order && this.data.order.tracking_no
    if (!no) {
      wx.showToast({ title: '物流信息暂未更新', icon: 'none' })
      return
    }
    wx.setClipboardData({ data: no, success: () => wx.showToast({ title: '单号已复制', icon: 'none' }) })
  },

  copyOrderNo() {
    wx.setClipboardData({ data: this.data.order.order_no })
  },

  goProduct(e) {
    wx.navigateTo({ url: `/pages/mall/mall-detail/mall-detail?id=${e.currentTarget.dataset.id}` })
  }
})
