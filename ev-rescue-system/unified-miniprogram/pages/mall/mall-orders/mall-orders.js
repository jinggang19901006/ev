// pages/mall/mall-orders/mall-orders.js
const api = require('../../../utils/api.js')
const mallPay = require('../../../utils/mall-pay.js')

Page({
  data: {
    tabs: [
      { key: 'all', label: '全部' },
      { key: 'pending_pay', label: '待付款' },
      { key: 'paid', label: '待发货' },
      { key: 'shipped', label: '待收货' },
      { key: 'completed', label: '已完成' },
      { key: 'cancelled', label: '已取消' }
    ],
    activeStatus: 'all',
    orders: [],
    loading: true
  },

  onLoad(options) {
    if (options && options.status) this.setData({ activeStatus: options.status })
    this.loadOrders()
  },

  onShow() {
    // 从详情页支付/取消返回时刷新
    if (this._needRefresh) {
      this._needRefresh = false
      this.loadOrders()
    }
  },

  async loadOrders() {
    this.setData({ loading: true })
    try {
      const data = await api.mall.orders({ status: this.data.activeStatus, page: 1, pageSize: 50 })
      const orders = (data.list || []).map(o => ({
        ...o,
        payText: Number(o.pay_amount).toFixed(2),
        items: (o.items || []).map(g => ({
          ...g,
          coverUrl: api.resolveImageUrl(g.cover || ''),
          priceText: Number(g.price).toFixed(2)
        }))
      }))
      this.setData({ orders, loading: false })
    } catch (e) {
      this.setData({ loading: false })
    }
  },

  onTabTap(e) {
    const key = e.currentTarget.dataset.key
    if (key === this.data.activeStatus) return
    this.setData({ activeStatus: key })
    this.loadOrders()
  },

  goDetail(e) {
    const id = e.currentTarget.dataset.id
    this._needRefresh = true
    wx.navigateTo({ url: `/pages/mall/mall-order-detail/mall-order-detail?id=${id}` })
  },

  onPay(e) {
    const id = e.currentTarget.dataset.id
    mallPay.payMallOrder(id)
      .then(() => {
        wx.showToast({ title: '支付成功', icon: 'success' })
        this.loadOrders()
      })
      .catch(err => {
        if (err && err.cancelled) return
        wx.showToast({ title: err.message || '支付失败', icon: 'none' })
      })
  },

  onCancel(e) {
    const id = e.currentTarget.dataset.id
    wx.showModal({
      title: '取消订单',
      content: '确定取消该订单吗？库存将自动释放',
      success: async (r) => {
        if (!r.confirm) return
        try {
          await api.mall.cancelOrder(id, '用户主动取消')
          wx.showToast({ title: '订单已取消', icon: 'success' })
          this.loadOrders()
        } catch (err) {
          wx.showToast({ title: err.message || '操作失败', icon: 'none' })
        }
      }
    })
  },

  onConfirm(e) {
    const id = e.currentTarget.dataset.id
    wx.showModal({
      title: '确认收货',
      content: '请确认已收到商品',
      success: async (r) => {
        if (!r.confirm) return
        try {
          await api.mall.confirmOrder(id)
          wx.showToast({ title: '已确认收货', icon: 'success' })
          this.loadOrders()
        } catch (err) {
          wx.showToast({ title: err.message || '操作失败', icon: 'none' })
        }
      }
    })
  },

  onTrack(e) {
    const id = e.currentTarget.dataset.id
    const order = this.data.orders.find(o => Number(o.id) === Number(id))
    if (!order || !order.tracking_no) {
      wx.showToast({ title: '物流信息暂未更新', icon: 'none' })
      return
    }
    wx.showModal({
      title: '物流信息',
      content: `${order.shipping_company || '快递'}：${order.tracking_no}`,
      showCancel: false
    })
  },

  onRemind() {
    wx.showToast({ title: '已提醒商家尽快发货', icon: 'none' })
  },

  noop() {},

  goMall() {
    wx.switchTab({ url: '/pages/mall/mall-home/mall-home' })
  }
})
