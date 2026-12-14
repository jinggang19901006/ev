// pages/mall/mall-address-list/mall-address-list.js
const api = require('../../../utils/api.js')

Page({
  data: {
    list: [],
    selectMode: false
  },

  onLoad(options) {
    this.setData({ selectMode: String(options.select || '') === '1' })
  },

  onShow() {
    this.loadList()
  },

  async loadList() {
    try {
      const list = (await api.mall.addresses() || []).map(a => ({
        ...a,
        regionText: [a.province, a.city, a.district].filter(Boolean).join(' ')
      }))
      this.setData({ list })
    } catch (e) {
      this.setData({ list: [] })
    }
  },

  onPick(e) {
    if (!this.data.selectMode) return
    const id = Number(e.currentTarget.dataset.id)
    const addr = this.data.list.find(a => Number(a.id) === id)
    if (!addr) return
    try { wx.setStorageSync('mall_picked_address', addr) } catch (err) {}
    wx.navigateBack()
  },

  onSetDefault(e) {
    const id = e.currentTarget.dataset.id
    api.mall.setDefaultAddress(id).then(() => {
      wx.showToast({ title: '已设为默认', icon: 'success' })
      this.loadList()
    }).catch(err => wx.showToast({ title: err.message || '操作失败', icon: 'none' }))
  },

  onEdit(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: `/pages/mall/mall-address-edit/mall-address-edit?id=${id || ''}` })
  },

  goEdit() {
    wx.navigateTo({ url: '/pages/mall/mall-address-edit/mall-address-edit' })
  },

  onDelete(e) {
    const id = e.currentTarget.dataset.id
    wx.showModal({
      title: '删除地址',
      content: '确定删除该收货地址吗？',
      success: (r) => {
        if (!r.confirm) return
        api.mall.deleteAddress(id).then(() => {
          wx.showToast({ title: '已删除', icon: 'success' })
          this.loadList()
        }).catch(err => wx.showToast({ title: err.message || '删除失败', icon: 'none' }))
      }
    })
  }
})
