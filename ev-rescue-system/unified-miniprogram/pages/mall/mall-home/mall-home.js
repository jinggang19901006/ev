// pages/mall/mall-home/mall-home.js
const api = require('../../../utils/api.js')
const cart = require('../../../utils/mall-cart.js')
const app = getApp()

Page({
  data: {
    enabled: true,
    loading: true,
    products: [],
    categories: [],
    activeCategory: '',
    keyword: '',
    page: 1,
    pageSize: 20,
    total: 0,
    hasMore: false,
    cartCount: 0
  },

  onLoad() {
    this.refreshEnabled()
  },

  onShow() {
    app.syncTabBar(this)
    this.setData({ cartCount: cart.cartCount() })
    // 每次回到 Tab 时同步一次开关（后台可能刚关闭商城）
    this.refreshEnabled()
  },

  async refreshEnabled() {
    const enabled = await app.loadMallEnabled()
    this.setData({ enabled })
    if (enabled) {
      this.loadCategories()
      this.reloadProducts()
    } else {
      this.setData({ loading: false })
    }
  },

  async loadCategories() {
    try {
      const list = await api.mall.categories()
      this.setData({ categories: [''].concat(list || []) })
    } catch (e) { /* 分类失败不阻塞商品列表 */ }
  },

  reloadProducts() {
    this.setData({ page: 1, products: [], loading: true })
    this.loadProducts()
  },

  async loadProducts() {
    try {
      const data = await api.mall.products({
        page: this.data.page,
        pageSize: this.data.pageSize,
        keyword: this.data.keyword,
        category: this.data.activeCategory
      })
      const incoming = (data.list || []).map(p => ({
        ...p,
        coverUrl: api.resolveImageUrl(p.cover || (p.images && p.images[0]) || ''),
        priceText: Number(p.price).toFixed(2),
        originText: Number(p.original_price).toFixed(2)
      }))
      const merged = this.data.page === 1 ? incoming : this.data.products.concat(incoming)
      this.setData({
        products: merged,
        total: data.total || 0,
        hasMore: merged.length < (data.total || 0),
        loading: false
      })
    } catch (e) {
      this.setData({ loading: false })
    }
  },

  onReachBottom() {
    if (!this.data.hasMore || this.data.loading || !this.data.enabled) return
    this.setData({ page: this.data.page + 1 })
    this.loadProducts()
  },

  onPullDownRefresh() {
    this.refreshEnabled().finally(() => wx.stopPullDownRefresh())
  },

  onKeywordInput(e) {
    this.setData({ keyword: e.detail.value })
  },

  onSearch() {
    if (!this.data.enabled) return
    this.reloadProducts()
  },

  onClearKeyword() {
    this.setData({ keyword: '' })
    this.reloadProducts()
  },

  onCategoryTap(e) {
    const cat = e.currentTarget.dataset.cat || ''
    if (cat === this.data.activeCategory) return
    this.setData({ activeCategory: cat })
    this.reloadProducts()
  },

  goDetail(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: `/pages/mall/mall-detail/mall-detail?id=${id}` })
  },

  goCart() {
    wx.navigateTo({ url: '/pages/mall/mall-cart/mall-cart' })
  },

  goHome() {
    wx.switchTab({ url: '/pages/home-user/home-user' })
  }
})
