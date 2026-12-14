// pages/auth-entry/auth-entry.js
// 统一登录入口（微信手机号一键登录/注册，无需短信验证码）：
// 1. 选择身份（普通车主 / 救援司机）→ 2. 勾选协议 → 3. 点微信手机号按钮，选号即登录/自动注册
// 已登录用户冷启动：本地会话经 /auth/me 验活后无感进入首页；仅「我的」页手动退出才会清退
const api = require('../../utils/api.js');

Page({
  data: {
    loading: false,
    // 记住上次选择的角色并默认选中
    roleSelected: '', // 'user' | 'driver'
    // 协议勾选（默认勾选，保证流程简单；取消勾选则按钮拦截）
    agreed: true,
    // 状态栏高度
    statusBarHeight: 20,
    // 启动会话校验中：true 时只展示启动态，避免入口页一闪而过
    sessionChecking: true
  },

  onLoad() {
    const app = getApp();
    const statusBarHeight = (app.globalData && app.globalData.statusBarHeight) || 20;
    let savedRole = '';
    try {
      savedRole = wx.getStorageSync('uni_role') || '';
    } catch (e) { /* ignore */ }
    this.setData({ statusBarHeight, roleSelected: savedRole || '' });
    this.bootstrapSession();
  },

  /**
   * 启动会话恢复（登录态持久化的核心）：
   * 1. 本地无 token/role → 直接展示身份选择页
   * 2. 本地有会话 → 静默调用 /auth/me 服务端验活：
   *    - 有效：reLaunch 进对应角色首页，用户无感知
   *    - 明确失效(401)：request 层已清退，展示身份选择页
   *    - 网络异常：保守保留本地会话并乐观进首页，后续业务请求若遇 401 会统一清退
   */
  async bootstrapSession() {
    const app = getApp();
    if (!app.isLoggedIn()) {
      this.setData({ sessionChecking: false });
      return;
    }
    try {
      const me = await api.authMe({ silent: true, showLoading: false });
      app.globalData.roles = (me && me.roles) || app.globalData.roles || [];
      const role = app.globalData.currentRole;
      this.setData({ sessionChecking: false });
      this._toHome(role);
    } catch (e) {
      if (e && e.authExpired) {
        // 服务端明确拒绝：清退已在 request 层完成，停留在入口页
        this.setData({ sessionChecking: false, roleSelected: '' });
      } else {
        // 网络/冷启动类异常：乐观放行，保留登录态，避免弱网下强制重复登录
        const role = app.globalData.currentRole;
        this.setData({ sessionChecking: false });
        this._toHome(role);
      }
    }
  },

  pickRole(e) {
    const role = e.currentTarget.dataset.role;
    if (role) this.setData({ roleSelected: role });
    try { wx.setStorageSync('uni_role', role); } catch (err) { /* ignore */ }
  },

  toggleAgree() {
    this.setData({ agreed: !this.data.agreed });
  },

  openTerms() {
    wx.navigateTo({ url: '/pages/agreement/agreement?type=terms' });
  },

  openPrivacy() {
    wx.navigateTo({ url: '/pages/agreement/agreement?type=privacy' });
  },

  /**
   * 微信手机号一键登录/注册
   * 触发源：<button open-type="getPhoneNumber" bindgetphonenumber>
   * e.detail.code 为手机号授权码，由后端调微信 getuserphonenumber 换取真实手机号
   */
  async onGetPhoneNumber(e) {
    const detail = e.detail || {};
    if (detail.errMsg !== 'getPhoneNumber:ok' || !detail.code) {
      return wx.showToast({ title: '已取消手机号授权', icon: 'none' });
    }
    if (!this.data.roleSelected) {
      return wx.showToast({ title: '请先选择使用身份', icon: 'none' });
    }
    if (!this.data.agreed) {
      return wx.showToast({ title: '请先阅读并勾选协议', icon: 'none' });
    }
    if (this.data.loading) return;
    this.setData({ loading: true });
    try {
      // 每次点击实时取 wx.login code，避免预取 code 过期/被消费
      const loginCode = await new Promise((resolve) => {
        wx.login({ success: (r) => resolve(r && r.code ? r.code : ''), fail: () => resolve('') });
      });
      const login = await api.loginByPhone({
        phoneCode: detail.code,
        loginCode,
        role: this.data.roleSelected
      });
      getApp().saveLogin({
        token: login.token,
        role: login.role,
        account: login.account,
        profile: login.profile
      });
      await getApp().refreshMe();
      if (login.driver_need_approve) {
        wx.showToast({ title: '提交成功，等待后台审核', icon: 'none', duration: 1800 });
      } else {
        wx.showToast({ title: login.is_new_account ? '注册成功' : '登录成功', icon: 'success' });
      }
      // 新注册用户：进入独立的头像昵称完善页（可跳过）；老用户直接回首页
      const delay = login.driver_need_approve ? 1500 : 500;
      setTimeout(() => {
        if (login.is_new_account) {
          wx.reLaunch({
            url: '/pages/profile-setup/profile-setup?role=' + login.role +
              (login.driver_need_approve ? '&approve=1' : '')
          });
        } else {
          this._toHome(login.role);
        }
      }, delay);
    } catch (err) {
      // request 层已统一 Toast，这里兜底
      if (err && err.message) wx.showToast({ title: err.message, icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },

  // 免登"游客体验"：直接进入用户首页（部分功能受限）
  onTapGuest() {
    getApp().globalData.currentRole = 'user';
    this._toHome('user');
  },

  _toHome(role) {
    // reLaunch 清空栈：首页作为根页，返回键不会退回登录页
    wx.reLaunch({
      url: role === 'driver' ? '/pages/home-driver/home-driver' : '/pages/home-user/home-user'
    });
  }
});
