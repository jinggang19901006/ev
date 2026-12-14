/**
 * pages/home-user/home-user.js - 用户端首页（真实地图 + 视野内在线救援车）
 * 地图：微信原生 <map>（腾讯地图底图/路网），支持拖动、双指缩放、双击放大
 * 司机：GET /api/dispatch/nearby-drivers 按当前视野范围返回在线司机（直线距离 + 粗算 ETA）
 * 计价：GET /api/config/pricing 真实定价配置，取不到时不展示价格卡（不展示假数据）
 */
const api = require('../../utils/api.js')
const time = require('../../utils/time.js')
const app = getApp()

const DEFAULT_CENTER = { lat: 31.4637, lng: 104.7416 } // 定位未就绪时的初始视野：绵阳涪城区
const DEFAULT_SCALE = 14
const MIN_SCALE = 6
const MAX_SCALE = 18
const PIN_PATH = '/assets/map/driver-pin.png'
const PIN_W = 26
const PIN_H = 33
// 定位后把地图中心南移一点，让蓝色定位点露在底部抽屉上方
const LOCATE_OFFSET_LAT = 0.004

function haversineKm(a, b) {
  const R = 6371.0088
  const rad = d => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(s))
}

Page({
  data: {
    statusBarHeight: 20,
    // 地图
    center: DEFAULT_CENTER,
    scale: DEFAULT_SCALE,
    markers: [],
    locationReady: false,
    permDenied: false,
    // 视野信息
    regionText: '定位中…',
    regionLoading: false,
    radiusText: '—',
    zoomText: 'z' + DEFAULT_SCALE,
    onlineCount: 0,
    showEmpty: false,
    locTitle: '正在获取定位…',
    locCoord: '',
    // 视图状态
    sheetCollapsed: false,
    refreshing: false,
    driverCard: null,
    // 业务数据
    activeOrder: null,
    activeOrderText: '',
    pricing: null,
    servicePhone: '15228301555',
    services: [
      { name: '60kW 快充', desc: '直流移动补电' },
      { name: '上门补电', desc: '现场免拖车' },
      { name: '应急送电', desc: '24 小时响应' },
      { name: '专业作业', desc: '持证团队' }
    ]
  },

  onLoad() {
    this._driverMap = {}
    this._scale = DEFAULT_SCALE
    this._regionTimer = null
    this._regionFetching = false

    this.setData({
      statusBarHeight: (app.globalData && app.globalData.statusBarHeight) || 20,
      servicePhone: (app.globalData && app.globalData.servicePhone) || '15228301555'
    })

    this.loadPricing()
    this.initLocation()
  },

  onShow() {
    app.syncTabBar(this)
    if (this.getToken()) this.checkActiveOrder()
    // 从系统设置页返回：用户可能刚刚打开了定位权限
    if (this.data.permDenied) this.recheckLocationAuth()
    // 从下单/订单页返回：司机可能已被订单占用，重新按视野拉一次
    if (this._hasShown) this.scheduleRegionRefresh(300)
    this._hasShown = true
  },

  onUnload() {
    if (this._regionTimer) clearTimeout(this._regionTimer)
  },

  onHide() {
    if (this._regionTimer) clearTimeout(this._regionTimer)
  },

  // ================= 登录/定位基础 =================
  getToken() {
    return (app.globalData && app.globalData.token) ||
      wx.getStorageSync('uni_token') || wx.getStorageSync('token') || ''
  },

  getMapCtx() {
    if (!this._mapCtx) this._mapCtx = wx.createMapContext('homeMap', this)
    return this._mapCtx
  },

  /**
   * 定位：成功则把地图移到我的位置；失败则降级为绵阳城区默认视野并提示授权
   */
  initLocation() {
    wx.getLocation({
      type: 'gcj02',
      success: (res) => {
        const lat = Number(res.latitude)
        const lng = Number(res.longitude)
        this.setData({
          center: { lat: lat - LOCATE_OFFSET_LAT, lng },
          scale: 15,
          locationReady: true,
          permDenied: false,
          locTitle: '当前定位',
          locCoord: `${lat.toFixed(5)}, ${lng.toFixed(5)}`
        })
        this._scale = 15
        this.scheduleRegionRefresh(600)
      },
      fail: (err) => {
        const msg = String((err && err.errMsg) || '')
        const denied = /auth deny|authDeny|authorize|permission/i.test(msg)
        console.error('[location] 定位失败', msg)
        this.setData({
          center: DEFAULT_CENTER,
          scale: 13,
          locationReady: false,
          permDenied: denied,
          locTitle: denied ? '定位权限未开启' : '定位失败',
          locCoord: '当前为绵阳市区默认视野'
        })
        this._scale = 13
        this.scheduleRegionRefresh(600)
      }
    })
  },

  recheckLocationAuth() {
    wx.getSetting({
      success: (res) => {
        if (res.authSetting && res.authSetting['scope.userLocation']) {
          this.initLocation()
        }
      }
    })
  },

  onOpenSetting() {
    wx.openSetting({
      success: (res) => {
        if (res.authSetting && res.authSetting['scope.userLocation']) {
          this.initLocation()
        } else {
          wx.showToast({ title: '未开启定位权限', icon: 'none' })
        }
      },
      fail: () => wx.showToast({ title: '打开设置失败，请在微信设置中开启定位', icon: 'none' })
    })
  },

  // ================= 地图视野联动 =================
  getMapState() {
    const ctx = this.getMapCtx()
    return new Promise((resolve) => {
      if (!ctx || typeof ctx.getRegion !== 'function') return resolve(null)
      ctx.getRegion({
        success: (region) => {
          const sw = region && region.southwest
          const ne = region && region.northeast
          if (!sw || !ne) return resolve(null)
          const center = {
            lat: (Number(sw.latitude) + Number(ne.latitude)) / 2,
            lng: (Number(sw.longitude) + Number(ne.longitude)) / 2
          }
          const radiusKm = haversineKm(center, { lat: Number(ne.latitude), lng: Number(ne.longitude) })
          ctx.getScale({
            success: (res) => resolve({ center, radiusKm, scale: Number(res.scale) || this.data.scale }),
            fail: () => resolve({ center, radiusKm, scale: this.data.scale })
          })
        },
        fail: () => resolve(null)
      })
    })
  },

  onRegionChange(e) {
    const detail = e.detail || {}
    const type = detail.type || e.type
    if (type !== 'end') return
    // 程序化设置中心/标注会触发 causedBy=update，忽略避免回环请求
    if ((detail.causedBy || e.causedBy) === 'update') return
    this.scheduleRegionRefresh(400)
  },

  scheduleRegionRefresh(delay) {
    if (this._regionTimer) clearTimeout(this._regionTimer)
    this._regionTimer = setTimeout(() => {
      this._regionTimer = null
      this.refreshRegion()
    }, typeof delay === 'number' ? delay : 400)
  },

  formatRadius(km) {
    if (!Number.isFinite(km)) return '—'
    return km >= 1 ? `${km.toFixed(1)} km` : `${Math.round(km * 1000)} m`
  },

  async refreshRegion(options) {
    const opts = options || {}
    if (this._regionFetching) return
    this._regionFetching = true
    this.setData({ regionLoading: true })

    const state = await this.getMapState()
    const center = (state && state.center) || this.data.center || DEFAULT_CENTER
    const radius = Number(state && state.radiusKm) || 6
    const scale = Number(state && state.scale) || this.data.scale
    this._scale = scale
    const requestRadius = Math.min(30, Math.max(0.5, radius))
    this.setData({ radiusText: this.formatRadius(requestRadius), zoomText: 'z' + scale })

    try {
      const data = await api.dispatch.nearbyDrivers({
        lat: Number(center.lat).toFixed(6),
        lng: Number(center.lng).toFixed(6),
        radiusKm: requestRadius.toFixed(2),
        limit: 50
      })
      const list = data && Array.isArray(data.list) ? data.list : []
      this._driverMap = {}
      list.forEach(item => { this._driverMap[item.id] = item })
      const activeId = this.data.driverCard ? this.data.driverCard.id : null
      this.setData({
        markers: list.map(item => this.buildMarker(item, Number(item.id) === Number(activeId))),
        onlineCount: list.length,
        regionLoading: false,
        regionText: list.length ? `视野内在线救援车 ${list.length} 台` : '视野内暂无在线救援车',
        showEmpty: list.length === 0
      })
      if (opts.toast) {
        wx.showToast({
          title: list.length ? `当前视野 ${list.length} 台在线` : '当前视野暂无在线救援车',
          icon: 'none'
        })
      }
    } catch (err) {
      console.error('[nearby-drivers] 拉取失败', err)
      this.setData({
        regionLoading: false,
        regionText: '司机位置载入失败，点刷新重试',
        showEmpty: false
      })
    } finally {
      this._regionFetching = false
    }
  },

  buildMarker(item, active) {
    return {
      id: Number(item.id),
      latitude: Number(item.lat),
      longitude: Number(item.lng),
      iconPath: PIN_PATH,
      width: active ? 32 : PIN_W,
      height: active ? 40 : PIN_H,
      anchor: { x: 0.5, y: 1 },
      zIndex: active ? 10 : 1,
      callout: {
        content: `${item.name} · ${item.distance_km}km · 约${item.eta_min}分钟`,
        color: '#e8eef5',
        bgColor: '#0d2540',
        borderColor: '#00d4ff',
        borderWidth: 1,
        borderRadius: 8,
        padding: 8,
        fontSize: 11,
        textAlign: 'center',
        display: 'BYCLICK'
      }
    }
  },

  // ================= 地图交互 =================
  onZoomIn() {
    this.zoomBy(1)
  },

  onZoomOut() {
    this.zoomBy(-1)
  },

  zoomBy(delta) {
    const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, (this._scale || this.data.scale) + delta))
    if (next === this._scale) return
    this._scale = next
    this.setData({ scale: next, zoomText: 'z' + next })
    this.scheduleRegionRefresh(500)
  },

  onLocate() {
    wx.getLocation({
      type: 'gcj02',
      success: (res) => {
        const lat = Number(res.latitude)
        const lng = Number(res.longitude)
        this._scale = 15
        this.setData({
          center: { lat: lat - LOCATE_OFFSET_LAT, lng },
          scale: 15,
          locationReady: true,
          permDenied: false,
          locTitle: '当前定位',
          locCoord: `${lat.toFixed(5)}, ${lng.toFixed(5)}`
        })
        this.scheduleRegionRefresh(600)
        wx.showToast({ title: '已回到我的位置', icon: 'none' })
      },
      fail: () => {
        this.setData({ permDenied: true, locTitle: '定位权限未开启' })
        wx.showToast({ title: '定位失败，请开启定位权限', icon: 'none' })
      }
    })
  },

  onRefresh() {
    if (this.data.refreshing) return
    this.setData({ refreshing: true })
    this.refreshRegion({ toast: true })
    setTimeout(() => this.setData({ refreshing: false }), 800)
  },

  onMarkerTap(e) {
    const detail = e.detail || {}
    const id = Number(detail.markerId != null ? detail.markerId : e.markerId)
    const driver = this._driverMap && this._driverMap[id]
    if (!driver) return
    const markers = (this.data.markers || []).map(m =>
      this._driverMap[m.id]
        ? this.buildMarker(this._driverMap[m.id], Number(m.id) === id)
        : m
    )
    this.setData({
      markers,
      driverCard: Object.assign({}, driver, {
        avatarText: String(driver.name || '司机').slice(0, 1)
      })
    })
  },

  onCloseDriverCard() {
    if (!this.data.driverCard) return
    const markers = (this.data.markers || []).map(m =>
      this._driverMap[m.id] ? this.buildMarker(this._driverMap[m.id], false) : m
    )
    this.setData({ driverCard: null, markers })
  },

  onMapTap() {
    if (this.data.driverCard) this.onCloseDriverCard()
  },

  // ================= 抽屉 / 入口 =================
  onToggleSheet() {
    this.setData({ sheetCollapsed: !this.data.sheetCollapsed })
  },

  onEntryRoad() {
    this.goOrder('road')
  },

  // 高速救援与道路救援一样直接进入下单页，区别只在下单页/司机端体现的 rescue_type
  onEntryHighway() {
    this.goOrder('highway')
  },

  onCallPlatform() {
    const phone = this.data.servicePhone
    if (!phone) {
      wx.showToast({ title: '未配置平台电话', icon: 'none' })
      return
    }
    wx.makePhoneCall({ phoneNumber: phone, fail: () => {} })
  },

  // 呼叫该车：携带司机编号进入下单页，该单直接派给这位司机，不走平台派单
  onCallDriver() {
    const driver = this.data.driverCard
    if (!driver) return
    this.onCloseDriverCard()
    this.goOrder('road', driver)
  },

  goOrder(rescueType, driver) {
    const token = this.getToken()
    if (!token) {
      wx.showToast({ title: '请先登录', icon: 'none' })
      setTimeout(() => {
        // tabBar 页跳登录必须 reLaunch
        wx.reLaunch({ url: '/pages/auth-entry/auth-entry' })
      }, 600)
      return
    }
    let url = '/pages/order/order?rescueType=' + (rescueType === 'highway' ? 'highway' : 'road')
    if (driver && driver.id) {
      url += '&driverId=' + encodeURIComponent(driver.id) +
        '&driverName=' + encodeURIComponent(driver.name || '') +
        '&driverDistance=' + encodeURIComponent(driver.distance_km != null ? driver.distance_km : '') +
        '&driverEta=' + encodeURIComponent(driver.eta_min != null ? driver.eta_min : '')
    }
    if (this.data.activeOrder) {
      wx.showModal({
        title: '提示',
        content: '您有正在进行中的救援订单，是否查看？',
        confirmText: '查看订单',
        cancelText: '继续下单',
        success: (res) => {
          if (res.confirm) {
            wx.switchTab({
              url: '/pages/order-user/order-user',
              fail: () => wx.reLaunch({ url: '/pages/order-user/order-user' })
            })
          } else {
            wx.navigateTo({ url })
          }
        }
      })
      return
    }
    wx.navigateTo({ url })
  },

  // ================= 数据加载 =================
  loadPricing() {
    api.config.pricing().then((data) => {
      const list = Array.isArray(data) ? data : []
      const small = list.find(item => item.vehicle_type === 'small') || list[0]
      if (!small) {
        this.setData({ pricing: null })
        return
      }
      const hour = time.getBeijingHour()
      this.setData({
        pricing: {
          isNight: hour >= 22 || hour < 6,
          day: Number(small.day_price) || 0,
          night: Number(small.night_price) || 0,
          baseDistance: Number(small.base_distance_km) || 0,
          extraPerKm: Number(small.extra_per_km) || 0,
          baseKwh: Number(small.base_kwh) || 0,
          extraKwhPrice: Number(small.extra_kwh_price) || 0
        }
      })
    }).catch((err) => {
      console.error('loadPricing error:', err)
      // 取不到真实定价就不展示价格卡，避免展示与后端不一致的假价格
      this.setData({ pricing: null })
    })
  },

  checkActiveOrder() {
    api.orders.active().then((data) => {
      const active = data && !Array.isArray(data) ? (data.order || data) : null
      if (!active) {
        this.setData({ activeOrder: null, activeOrderText: '' })
        return
      }
      const text = [
        active.status_cn || active.status || '',
        active.driver_name ? active.driver_name : '',
        active.rescue_type_cn || ''
      ].filter(Boolean).join(' · ')
      this.setData({ activeOrder: active, activeOrderText: text })
    }).catch((err) => {
      console.error('checkActiveOrder error:', err)
      this.setData({ activeOrder: null, activeOrderText: '' })
    })
  },

  onViewActiveOrder() {
    wx.switchTab({
      url: '/pages/order-user/order-user',
      fail: () => wx.reLaunch({ url: '/pages/order-user/order-user' })
    })
  }
})
