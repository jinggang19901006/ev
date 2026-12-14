/**
 * pages/sign/sign.js - 每日签到与积分中心
 * 数据全部以后端 /api/points/* 为唯一权威，前端只做展示与交互
 */
const api = require('../../utils/api.js')
const time = require('../../utils/time.js')

const TYPE_META = {
  sign: { label: '每日签到', positive: true },
  sign_bonus: { label: '连续签到奖励', positive: true },
  order_deduct: { label: '下单积分抵扣', positive: false },
  refund: { label: '退款积分返还', positive: true },
  admin_adjust: { label: '管理员调整', positive: null }
}

Page({
  data: {
    loading: true,
    signing: false,
    info: null,
    grid: [],
    records: [],
    recordTotal: 0,
    recordPage: 1,
    recordHasMore: false,
    rateText: '',
    ratioText: ''
  },

  onLoad() {
    this.loadAll()
  },

  onShow() {
    // 从支付页返回时刷新余额与签到状态
    if (this.data.info) this.loadAll(true)
  },

  loadAll(silent) {
    // 不使用全局 wx.showLoading：请求失败时 request 层的 showToast 会顶替 loading，
    // 导致 hideLoading 无配对告警；页面通过 data.loading 控制骨架态即可
    this.setData({ loading: true })
    Promise.all([this.loadInfo(), this.loadRecords(1, true)]).finally(() => {
      this.setData({ loading: false })
    })
  },

  loadInfo() {
    return api.points.signInfo().then(info => {
      const grid = this.buildGrid(info)
      const rate = Number(info.rate || 100)
      const ratioPercent = Math.round(Number(info.maxDeductRatio || 0.3) * 100)
      this.setData({
        info,
        grid,
        rateText: `${rate}积分抵1元`,
        ratioText: `单笔订单最多可抵${ratioPercent}%`
      })
    }).catch(err => {
      console.error('signInfo fail', err)
    })
  },

  /**
   * 构造签到日历格（WXML 不做任何运算，状态全部在此固化）
   * 天数上限：取14与最大里程碑天数的较大值
   */
  buildGrid(info) {
    const tiers = ((info && info.rules && info.rules.tiers) || [])
    const tierMap = {}
    tiers.forEach(t => { tierMap[Number(t.day)] = t })
    const continuousDays = Number((info && info.continuousDays) || 0)
    const todaySigned = Boolean(info && info.todaySigned)
    const maxDay = Math.max(14, ...tiers.map(t => Number(t.day) || 0), 14)
    const grid = []
    for (let day = 1; day <= maxDay; day += 1) {
      let state = 'future'
      if (day <= continuousDays) state = 'done'
      if (!todaySigned && day === continuousDays + 1) state = 'today'
      if (todaySigned && day === continuousDays) state = 'today-done'
      const tier = tierMap[day] || null
      grid.push({
        day,
        state,
        milestone: Boolean(tier),
        bonusText: tier ? `+${tier.bonus}` : '',
        tierName: tier ? tier.name : ''
      })
    }
    return grid
  },

  loadRecords(page, reset) {
    return api.points.records(page, 20).then(res => {
      const list = (res.list || []).map(r => {
        const meta = TYPE_META[r.change_type] || { label: r.change_type || '积分变动', positive: null }
        const amount = Number(r.change_amount || 0)
        const positive = meta.positive === null ? amount >= 0 : meta.positive
        return {
          ...r,
          typeLabel: meta.label,
          amountText: `${amount > 0 ? '+' : ''}${amount}`,
          amountClass: positive ? 'record-plus' : 'record-minus',
          timeText: time.formatDateTime(r.created_at)
        }
      })
      const merged = reset ? list : this.data.records.concat(list)
      this.setData({
        records: merged,
        recordTotal: Number(res.total || 0),
        recordPage: page,
        recordHasMore: merged.length < Number(res.total || 0)
      })
    }).catch(err => {
      console.error('records fail', err)
    })
  },

  onLoadMoreRecords() {
    if (!this.data.recordHasMore) return
    this.loadRecords(this.data.recordPage + 1, false)
  },

  onSign() {
    if (this.data.signing) return
    if (this.data.info && this.data.info.todaySigned) {
      wx.showToast({ title: '今日已签到，明天再来吧', icon: 'none' })
      return
    }
    this.setData({ signing: true })
    api.points.sign().then(data => {
      const parts = []
      parts.push(`基础积分 +${data.basePoints}`)
      if (Number(data.bonusPoints) > 0) parts.push(`里程碑奖励 +${data.bonusPoints}`)
      wx.showModal({
        title: `签到成功 · 第${data.continuousDays}天`,
        content: `${parts.join('\n')}\n当前积分：${data.balance}`,
        showCancel: false,
        confirmText: '开心收下'
      })
      this.loadAll(true)
    }).catch(err => {
      console.error('sign fail', err)
      // request 层已弹 Toast，这里仅刷新状态（例如其他端已签到）
      this.loadInfo()
    }).finally(() => {
      this.setData({ signing: false })
    })
  }
})
