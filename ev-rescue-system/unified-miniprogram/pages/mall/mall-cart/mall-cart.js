// pages/mall/mall-cart/mall-cart.js
const api = require('../../../utils/api.js')
const cart = require('../../../utils/mall-cart.js')
const app = getApp()

Page({
  data: {
    items: [],
    allSelected: false,
    selectedCount: 0,
    totalText: '0.00'
  },

  onShow() {
    this.refresh()
  },

  refresh() {
    const raw = cart.readCart()
    const items = raw.map(it => ({
      ...it,
      coverUrl: api.resolveImageUrl(it.cover || '')
    }))
    const selected = items.filter(it => it.selected)
    const total = selected.reduce((sum, it) => sum + Number(it.price) * Number(it.quantity), 0)
    this.setData({
      items: items.map(it => ({ ...it, priceText: Number(it.price).toFixed(2) })),
      allSelected: items.length > 0 && selected.length === items.length,
      selectedCount: selected.reduce((sum, it) => sum + Number(it.quantity), 0),
      totalText: total.toFixed(2)
    })
  },

  onToggle(e) {
    cart.toggleSelect(e.currentTarget.dataset.id)
    this.refresh()
  },

  onToggleAll() {
    cart.toggleSelectAll(!this.data.allSelected)
    this.refresh()
  },

  onStep(e) {
    const { id, delta } = e.currentTarget.dataset
    const item = this.data.items.find(it => Number(it.product_id) === Number(id))
    if (!item) return
    const next = Number(item.quantity) + Number(delta)
    if (next < 1 || next > Number(item.stock)) return
    cart.updateQuantity(id, next)
    this.refresh()
  },

  onRemove(e) {
    const id = e.currentTarget.dataset.id
    wx.showModal({
      title: '提示',
      content: '确定删除该商品吗？',
      success: (r) => {
        if (r.confirm) {
          cart.removeItems([id])
          this.refresh()
        }
      }
    })
  },

  onSettle() {
    if (!app.isLoggedIn()) {
      wx.showModal({
        title: '请先登录',
        content: '登录后即可结算下单',
        confirmText: '去登录',
        success: (r) => { if (r.confirm) wx.reLaunch({ url: '/pages/auth-entry/auth-entry' }) }
      })
      return
    }
    const selected = cart.readCart().filter(it => it.selected)
    if (!selected.length) return
    try { wx.setStorageSync('mall_checkout', selected) } catch (e) {}
    wx.navigateTo({ url: '/pages/mall/mall-order-confirm/mall-order-confirm?from=cart' })
  },

  goDetail(e) {
    wx.navigateTo({ url: `/pages/mall/mall-detail/mall-detail?id=${e.currentTarget.dataset.id}` })
  },

  goMall() {
    wx.switchTab({ url: '/pages/mall/mall-home/mall-home' })
  }
})
