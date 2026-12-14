// pages/mall/mall-address-edit/mall-address-edit.js
const api = require('../../../utils/api.js')

Page({
  data: {
    id: 0,
    form: {
      name: '',
      phone: '',
      province: '',
      city: '',
      district: '',
      detail: '',
      is_default: 0
    },
    region: [],
    regionText: '',
    saving: false
  },

  onLoad(options) {
    const id = Number(options.id || 0)
    this.setData({ id })
    if (id) this.loadAddress(id)
  },

  async loadAddress(id) {
    try {
      const list = await api.mall.addresses()
      const addr = (list || []).find(a => Number(a.id) === id)
      if (!addr) return
      const region = [addr.province, addr.city, addr.district].filter(Boolean)
      this.setData({
        form: {
          name: addr.name || '',
          phone: addr.phone || '',
          province: addr.province || '',
          city: addr.city || '',
          district: addr.district || '',
          detail: addr.detail || '',
          is_default: addr.is_default ? 1 : 0
        },
        region,
        regionText: region.join(' ')
      })
    } catch (e) {
      wx.showToast({ title: '地址加载失败', icon: 'none' })
    }
  },

  onInput(e) {
    const key = e.currentTarget.dataset.key
    this.setData({ [`form.${key}`]: e.detail.value })
  },

  onRegionChange(e) {
    const [province, city, district] = e.detail.value || []
    this.setData({
      region: e.detail.value,
      regionText: (e.detail.value || []).join(' '),
      'form.province': province || '',
      'form.city': city || '',
      'form.district': district || ''
    })
  },

  onDefaultChange(e) {
    this.setData({ 'form.is_default': e.detail.value ? 1 : 0 })
  },

  async onSave() {
    if (this.data.saving) return
    const f = this.data.form
    if (!f.name.trim()) return wx.showToast({ title: '请填写收货人', icon: 'none' })
    if (!/^1\d{10}$/.test(f.phone)) return wx.showToast({ title: '手机号格式不正确', icon: 'none' })
    if (!this.data.region.length) return wx.showToast({ title: '请选择所在地区', icon: 'none' })
    if (!f.detail.trim()) return wx.showToast({ title: '请填写详细地址', icon: 'none' })

    this.setData({ saving: true })
    try {
      const payload = { ...f }
      if (this.data.id) {
        await api.mall.updateAddress(this.data.id, payload)
      } else {
        await api.mall.createAddress(payload)
      }
      wx.showToast({ title: '保存成功', icon: 'success' })
      setTimeout(() => wx.navigateBack(), 600)
    } catch (e) {
      wx.showToast({ title: e.message || '保存失败', icon: 'none' })
    } finally {
      this.setData({ saving: false })
    }
  }
})
