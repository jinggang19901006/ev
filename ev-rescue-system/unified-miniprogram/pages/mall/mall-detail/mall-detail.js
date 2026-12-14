// pages/mall/mall-detail/mall-detail.js
const api = require('../../../utils/api.js')
const cart = require('../../../utils/mall-cart.js')

Page({
  data: {
    id: 0,
    product: null,
    quantity: 1,
    loading: true,
    cartCount: 0
  },

  onLoad(options) {
    this.setData({ id: Number(options.id || 0), cartCount: cart.cartCount() })
    this.loadProduct()
  },

  onShow() {
    this.setData({ cartCount: cart.cartCount() })
  },

  async loadProduct() {
    try {
      const p = await api.mall.productDetail(this.data.id)
      const imageUrls = (p.images && p.images.length ? p.images : [p.cover]).map(u => api.resolveImageUrl(u))
      const product = {
        ...p,
        imageUrls,
        priceText: Number(p.price).toFixed(2),
        originText: Number(p.original_price).toFixed(2),
        freightText: Number(p.freight || 0).toFixed(2),
        detailHtml: this.toRichHtml(p.detail)
      }
      this.setData({ product, loading: false })
    } catch (e) {
      this.setData({ loading: false })
    }
  },

  // 富文本：转义后把换行转为 <br>，后台文本框可直接维护
  toRichHtml(text) {
    if (!text) return ''
    const escaped = String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\n/g, '<br/>')
    return `<div style="color:#c6d2e0;font-size:28rpx;line-height:1.7;">${escaped}</div>`
  },

  onMinus() {
    if (this.data.quantity <= 1) return
    this.setData({ quantity: this.data.quantity - 1 })
  },

  onPlus() {
    const stock = Number(this.data.product.stock || 0)
    if (this.data.quantity >= stock) {
      wx.showToast({ title: '已达库存上限', icon: 'none' })
      return
    }
    this.setData({ quantity: this.data.quantity + 1 })
  },

  onAddCart() {
    const p = this.data.product
    if (Number(p.stock) <= 0) return
    cart.addToCart(p, this.data.quantity)
    this.setData({ cartCount: cart.cartCount() })
    wx.showToast({ title: '已加入购物车', icon: 'success' })
  },

  onBuyNow() {
    const p = this.data.product
    if (Number(p.stock) <= 0) return
    const items = [{
      product_id: p.id,
      name: p.name,
      cover: p.cover || (p.images && p.images[0]) || '',
      price: Number(p.price),
      stock: Number(p.stock),
      quantity: this.data.quantity
    }]
    try { wx.setStorageSync('mall_checkout', items) } catch (e) {}
    wx.navigateTo({ url: '/pages/mall/mall-order-confirm/mall-order-confirm?from=buy' })
  },

  previewImage(e) {
    wx.previewImage({ current: e.currentTarget.dataset.url, urls: this.data.product.imageUrls })
  },

  goCart() {
    wx.navigateTo({ url: '/pages/mall/mall-cart/mall-cart' })
  },

  goOrders() {
    wx.navigateTo({ url: '/pages/mall/mall-orders/mall-orders' })
  },

  goBack() {
    wx.navigateBack({ fail: () => wx.switchTab({ url: '/pages/mall/mall-home/mall-home' }) })
  }
})
