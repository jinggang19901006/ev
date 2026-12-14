// pages/mall/mall-order-confirm/mall-order-confirm.js
const api = require('../../../utils/api.js')
const cart = require('../../../utils/mall-cart.js')
const mallPay = require('../../../utils/mall-pay.js')

Page({
  data: {
    items: [],
    address: null,
    remark: '',
    goodsText: '0.00',
    freightText: '0.00',
    payText: '0.00',
    submitting: false
  },

  onLoad() {
    let checkout = []
    try { checkout = wx.getStorageSync('mall_checkout') || [] } catch (e) {}
    if (!checkout.length) {
      wx.showToast({ title: '没有待结算商品', icon: 'none' })
      setTimeout(() => wx.navigateBack(), 800)
      return
    }
    this.setData({ items: checkout })
    this.hydrateProducts(checkout)
    this.loadAddresses()
  },

  onShow() {
    // 从地址列表选择后带回
    try {
      const picked = wx.getStorageSync('mall_picked_address')
      if (picked) {
        this.setData({ address: this.decorateAddress(picked) })
        wx.removeStorageSync('mall_picked_address')
      }
    } catch (e) {}
  },

  // 拉取最新商品信息：校验在售状态、库存、运费（金额始终以后端为准，这里仅用于展示）
  async hydrateProducts(checkout) {
    try {
      const latest = await Promise.all(checkout.map(it => api.mall.productDetail(it.product_id)))
      const items = checkout.map(it => {
        const p = latest.find(x => Number(x.id) === Number(it.product_id)) || {}
        return {
          ...it,
          coverUrl: api.resolveImageUrl(it.cover || p.cover || ''),
          priceText: Number(p.price != null ? p.price : it.price).toFixed(2),
          freight: Number(p.freight || 0),
          stock: Number(p.stock || 0)
        }
      })
      const goods = items.reduce((s, it) => s + Number(it.price) * Number(it.quantity), 0)
      const freight = items.reduce((m, it) => Math.max(m, Number(it.freight || 0)), 0)
      this.setData({
        items,
        goodsText: goods.toFixed(2),
        freightText: freight.toFixed(2),
        payText: (goods + freight).toFixed(2)
      })
    } catch (e) {
      this.setData({
        items: checkout.map(it => ({ ...it, coverUrl: api.resolveImageUrl(it.cover || ''), priceText: Number(it.price).toFixed(2) }))
      })
    }
  },

  async loadAddresses() {
    try {
      const list = await api.mall.addresses()
      const def = (list || []).find(a => a.is_default) || (list || [])[0]
      if (def) this.setData({ address: this.decorateAddress(def) })
    } catch (e) { /* 未登录或无地址，提交前再拦截 */ }
  },

  decorateAddress(a) {
    return { ...a, regionText: [a.province, a.city, a.district].filter(Boolean).join(' ') }
  },

  chooseAddress() {
    wx.navigateTo({ url: '/pages/mall/mall-address-list/mall-address-list?select=1' })
  },

  onRemark(e) {
    this.setData({ remark: e.detail.value })
  },

  async onSubmit() {
    if (this.data.submitting) return
    if (!this.data.address) {
      wx.showToast({ title: '请先选择收货地址', icon: 'none' })
      return
    }
    const soldOut = this.data.items.find(it => Number(it.stock) <= 0)
    if (soldOut) {
      wx.showToast({ title: `「${soldOut.name}」已售罄`, icon: 'none' })
      return
    }
    this.setData({ submitting: true })
    try {
      const order = await api.mall.createOrder({
        items: this.data.items.map(it => ({ product_id: it.product_id, quantity: it.quantity })),
        address_id: this.data.address.id,
        remark: this.data.remark
      })
      // 清理购物车中已购买商品（立即购买场景下购物车本来就没有这些项，清理无副作用）
      cart.clearPurchased(this.data.items)
      try { wx.removeStorageSync('mall_checkout') } catch (e) {}

      // 直接拉起支付；取消或失败都进入订单详情，保留待付款订单
      try {
        await mallPay.payMallOrder(order.id)
        wx.showToast({ title: '支付成功', icon: 'success' })
      } catch (payErr) {
        if (payErr && payErr.cancelled) {
          wx.showToast({ title: '已取消支付', icon: 'none' })
        } else {
          wx.showToast({ title: payErr.message || '支付未完成', icon: 'none' })
        }
      }
      wx.redirectTo({ url: `/pages/mall/mall-order-detail/mall-order-detail?id=${order.id}` })
    } catch (e) {
      wx.showToast({ title: e.message || '下单失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  }
})
