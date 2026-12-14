// pages/role-switch/role-switch.js
// 需求1：一个账号可切换 user / driver（只要该账号开通了两个身份）
// 未开通身份：点「去开通」唤起微信手机号授权，后端自动补开角色，无需短信验证码
const api = require('../../utils/api.js');
Page({
  data: { roles: [], currentRole: '', loading: false },
  onLoad() {
    const app = getApp();
    this.setData({
      roles: app.globalData.roles && app.globalData.roles.length ? app.globalData.roles : [],
      currentRole: app.globalData.currentRole || ''
    });
    if (!this.data.roles.length) {
      app.refreshMe().then(me => {
        if (me) this.setData({ roles: me.roles || [] });
      });
    }
  },

  // 阻止「去开通」按钮的 tap 冒泡到父级卡片的 switchTo
  stopProp() {},

  async switchTo(e) {
    const role = e.currentTarget.dataset.role;
    if (role === this.data.currentRole) return;
    if (!this.data.roles.includes(role)) {
      return wx.showToast({ title: '请点击右侧「去开通」完成身份开通', icon: 'none' });
    }
    this.setData({ loading: true });
    try {
      const res = await getApp().switchRole(role);
      if (res.ok) {
        wx.showToast({ title: '切换成功', icon: 'success' });
        setTimeout(() => {
          wx.reLaunch({ url: role === 'driver' ? '/pages/home-driver/home-driver' : '/pages/home-user/home-user' });
        }, 400);
      } else {
        wx.showToast({ title: res.message || '切换失败', icon: 'none' });
      }
    } catch (e) {} finally { this.setData({ loading: false }); }
  },

  /**
   * 开通未拥有的角色：getPhoneNumber 回调 → 后端按手机号找/建账号并补开角色
   */
  async onAddRolePhone(e) {
    const detail = e.detail || {};
    const role = e.currentTarget.dataset.role;
    if (detail.errMsg !== 'getPhoneNumber:ok' || !detail.code) {
      return wx.showToast({ title: '已取消手机号授权', icon: 'none' });
    }
    this.setData({ loading: true });
    try {
      const loginCode = await new Promise((resolve) => {
        wx.login({ success: (r) => resolve(r && r.code ? r.code : ''), fail: () => resolve('') });
      });
      const res = await api.loginByPhone({ phoneCode: detail.code, loginCode, role });
      getApp().saveLogin({
        token: res.token,
        role: res.role,
        account: res.account,
        profile: res.profile
      });
      await getApp().refreshMe();
      this.setData({ roles: getApp().globalData.roles || [] });
      wx.showToast({
        title: res.driver_need_approve ? '已开通，等待后台审核' : '身份开通成功',
        icon: 'none',
        duration: 1600
      });
      setTimeout(() => {
        wx.reLaunch({ url: role === 'driver' ? '/pages/home-driver/home-driver' : '/pages/home-user/home-user' });
      }, 1400);
    } catch (err) {
      // request 层已统一 Toast
    } finally {
      this.setData({ loading: false });
    }
  }
});
