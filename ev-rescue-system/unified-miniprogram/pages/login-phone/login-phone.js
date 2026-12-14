// pages/login-phone/login-phone.js
// 需求2：老用户登录（不注册，验证码/微信登录）
const api = require('../../utils/api.js');

Page({
  data: {
    phone: '',
    role: 'user',            // 'user' | 'driver'
    code: '',
    sending: false,
    counter: 0,
    loading: false,
    wxCode: '',
    roleText: '',
    timer: null
  },

  onLoad(opts) {
    const role = opts.role || 'user';
    this.setData({ phone: opts.phone || '', role, roleText: role === 'user' ? '普通车主' : '救援司机' });
    wx.login({ success: r => r && r.code && this.setData({ wxCode: r.code }) });
  },

  onUnload() {
    if (this.data.timer) clearInterval(this.data.timer);
  },

  onInput(e) {
    const key = e.currentTarget.dataset.key;
    this.setData({ [key]: e.detail.value });
  },

  // 点击发送验证码：生产环境走真实短信通道，开发环境后端可能返回 dev_code 提示
  async onSendSms() {
    const phone = (this.data.phone || '').trim();
    if (!/^1[3-9]\d{9}$/.test(phone)) return wx.showToast({ title: '手机号格式错误', icon: 'none' });
    if (this.data.sending) return;
    this.setData({ sending: true, counter: 60 });
    try {
      const data = await api.sendSms(phone, 'login');
      const tip = data && data.dev_code ? `开发模式验证码：${data.dev_code}` : '验证码已发送，请注意查收短信';
      wx.showToast({ title: tip, icon: 'none' });
      const timer = setInterval(() => {
        const c = this.data.counter - 1;
        if (c <= 0) {
          clearInterval(this.data.timer);
          this.setData({ sending: false, counter: 0, timer: null });
        } else {
          this.setData({ counter: c });
        }
      }, 1000);
      this.setData({ timer });
    } catch (e) {
      this.setData({ sending: false, counter: 0 });
    }
  },

  async onTapLogin() {
    const { phone, code, role, wxCode } = this.data;
    if (!/^1[3-9]\d{9}$/.test(phone)) return wx.showToast({ title: '手机号格式错误', icon: 'none' });
    if (!code || code.length < 4) return wx.showToast({ title: '请输入验证码', icon: 'none' });
    this.setData({ loading: true });
    try {
      const login = await api.loginBySms({ phone, code, role, wx_code: wxCode });
      getApp().saveLogin({ token: login.token, role: login.role, account: login.account, profile: login.profile });
      await getApp().refreshMe();
      wx.showToast({ title: '登录成功', icon: 'success' });
      setTimeout(() => {
        wx.reLaunch({ url: role === 'driver' ? '/pages/home-driver/home-driver' : '/pages/home-user/home-user' });
      }, 400);
    } catch (e) {
      // 后端明确建议注册（手机号未注册 / 未开通该角色）→ 带手机号跳注册页，避免用户重复输入
      const needRegister = e.suggestNext === 'register' || /尚未注册|请先注册|未开通/.test(e.message || '');
      if (needRegister) {
        wx.showToast({ title: '该身份尚未注册，即将跳转注册', icon: 'none' });
        setTimeout(() => {
          wx.redirectTo({ url: `/pages/register-phone/register-phone?phone=${encodeURIComponent(phone)}&role=${role}` });
        }, 700);
      }
      // 其它错误（验证码错误/网络异常）由 request 层统一 Toast，停留本页重试
    } finally {
      this.setData({ loading: false });
    }
  },

  onTapWxLogin() {
    // 微信一键登录逻辑在 auth-entry，返回上一页即可；非栈顶进入时兜底 reLaunch
    wx.navigateBack({
      fail: () => wx.reLaunch({ url: '/pages/auth-entry/auth-entry' })
    });
  },

  goRegister() {
    // 手机号可为空（用户可能尚未输入），注册页自带手机号输入框
    const phone = (this.data.phone || '').trim();
    const query = phone
      ? `?phone=${encodeURIComponent(phone)}&role=${this.data.role}`
      : `?role=${this.data.role}`;
    wx.redirectTo({ url: `/pages/register-phone/register-phone${query}` });
  },

  openTerms() {
    wx.navigateTo({ url: '/pages/agreement/agreement?type=terms' });
  },

  openPrivacy() {
    wx.navigateTo({ url: '/pages/agreement/agreement?type=privacy' });
  }
});
