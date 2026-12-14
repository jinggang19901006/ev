/**
 * pages/profile-setup/profile-setup.js
 * 新用户手机号一键注册成功后的独立资料完善页（二段式第二步）
 *  - 头像：open-type="chooseAvatar" 回调本地临时路径 → 登录态下 uploadImage 换永久 URL
 *  - 昵称：input type="nickname"，键盘可一键填充微信昵称
 *  - 均为选填，可跳过；保存失败不强制，用户仍可进首页
 */
const api = require('../../utils/api.js');
const app = getApp();

Page({
  data: {
    statusBarHeight: 20,
    role: 'user',
    needApprove: false,
    tempAvatar: '',
    nickname: '',
    saving: false
  },

  onLoad(query) {
    const statusBarHeight = (app.globalData && app.globalData.statusBarHeight) || 20;
    const role = (query && query.role === 'driver') ? 'driver' : 'user';
    const needApprove = !!(query && query.approve === '1');
    this.setData({ statusBarHeight, role, needApprove });

    // 异常兜底：无登录态直接进入本页时回到登录入口
    const token = (app.globalData && app.globalData.token) || wx.getStorageSync('uni_token');
    if (!token) {
      wx.reLaunch({ url: '/pages/auth-entry/auth-entry' });
      return;
    }
    if (needApprove) {
      wx.showToast({ title: '提交成功，等待后台审核', icon: 'none', duration: 1800 });
    }
  },

  // 微信头像选择（e.detail.avatarUrl 为本地临时文件）
  onChooseAvatar(e) {
    const avatarUrl = (e.detail && e.detail.avatarUrl) || '';
    if (avatarUrl) this.setData({ tempAvatar: avatarUrl });
  },

  // 微信昵称输入
  onNicknameInput(e) {
    this.setData({ nickname: (e.detail && e.detail.value) || '' });
  },

  async onSave() {
    if (this.data.saving) return;
    const nickname = (this.data.nickname || '').trim();
    const hasAvatar = !!this.data.tempAvatar;
    // 什么都没填：等同于跳过，直接进首页
    if (!nickname && !hasAvatar) return this._goHome();

    this.setData({ saving: true });
    try {
      const payload = {};
      if (nickname) payload.nickname = nickname;
      if (hasAvatar) {
        const uploaded = await api.uploadImage(this.data.tempAvatar);
        if (uploaded && uploaded.url) payload.avatar = uploaded.url;
      }
      const updated = await api.updateProfile(payload);
      if (updated && updated.account) {
        app.saveLogin({
          token: app.globalData.token || wx.getStorageSync('uni_token'),
          role: this.data.role,
          account: updated.account,
          profile: updated.profile || app.globalData.profile
        });
      }
      wx.showToast({ title: '资料已保存', icon: 'success' });
      setTimeout(() => this._goHome(), 500);
    } catch (err) {
      // 保存失败不阻断：提示后允许重试或跳过
      wx.showToast({ title: (err && err.message) || '保存失败，可稍后再试', icon: 'none' });
      this.setData({ saving: false });
    }
  },

  onSkip() {
    this._goHome();
  },

  _goHome() {
    wx.reLaunch({
      url: this.data.role === 'driver'
        ? '/pages/home-driver/home-driver'
        : '/pages/home-user/home-user'
    });
  }
});
