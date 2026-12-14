// utils/mall-pay.js
// 商城订单支付助手：复用微信支付 v3 调起参数，统一处理 openid 补绑、取消、对账
const api = require('./api.js')
const app = getApp()

/**
 * 拉起商城订单支付
 * @param {number} orderId 商城订单 id
 * @returns {Promise<object>} 成功 resolve 订单数据；用户取消/失败 reject
 */
function payMallOrder(orderId) {
  return doPay(orderId)
}

async function doPay(orderId) {
  let res
  try {
    res = await api.mall.payOrder(orderId, 'wechat')
  } catch (err) {
    // 未绑定 openid：wx.login 换 code 补绑后重试一次
    if (err && err.data && err.data.need_bind_openid) {
      await ensureOpenid()
      res = await api.mall.payOrder(orderId, 'wechat')
    } else {
      throw err
    }
  }

  // mock 通道（后端未配置真实商户时的联调兜底）
  if (res.mode === 'mock' || !res.need_wx_pay) {
    return res
  }

  await invokeWxPay(res.payment_params)
  // 支付成功后主动对账，防止回调延迟导致订单状态不更新
  try {
    const synced = await api.mall.syncOrder(orderId)
    return synced || res
  } catch (e) {
    return res
  }
}

function ensureOpenid() {
  return new Promise((resolve, reject) => {
    wx.login({
      success: async (loginRes) => {
        try {
          const data = await api.payments.bindOpenid(loginRes.code)
          if (app && app.globalData) app.globalData.wxOpenid = data.openid || ''
          resolve(data)
        } catch (e) {
          reject(e)
        }
      },
      fail: () => reject(new Error('微信登录失败，请重试'))
    })
  })
}

function invokeWxPay(params) {
  return new Promise((resolve, reject) => {
    wx.requestPayment({
      timeStamp: params.timeStamp,
      nonceStr: params.nonceStr,
      package: params.package,
      signType: params.signType || 'RSA',
      paySign: params.paySign,
      success: resolve,
      fail: (err) => {
        const msg = (err && err.errMsg) || ''
        if (/cancel/.test(msg)) {
          const cancel = new Error('已取消支付')
          cancel.cancelled = true
          return reject(cancel)
        }
        reject(new Error('支付失败，请稍后重试'))
      }
    })
  })
}

module.exports = { payMallOrder }
