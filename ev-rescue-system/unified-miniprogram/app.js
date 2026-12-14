// app.js
// 统一版小程序：用户+司机二合一
// 关键：全局状态中记录当前角色 currentRole，不同角色展示不同首页/功能
const api = require('./utils/api.js');
const env = require('./config/env.js');

App({
  globalData: {
    apiUrl: '',
    fileBaseUrl: '',
    apiHost: '',
    isDevtools: false,
    useCloudContainer: false,
    cloudEnvId: '',
    cloudService: '',
    servicePhone: '15228301555',
    token: '',
    account: null,           // unified_accounts（手机号+微信+主身份）
    profile: null,           // 当前角色的详细资料（user or driver）
    currentRole: '',         // user / driver / ''（未选）
    roles: [],               // 当前账号已开通的所有角色：[{role, id?}]
    wxOpenid: '',            // 登录后拿到的openid
    statusBarHeight: 0,      // 自定义导航栏用
    navBarHeight: 0,
    levelDict: [],           // V1-V7字典（用于展示渐变色徽章）
    mallEnabled: false       // 商城模块开关（后台 mall_enabled 控制，关闭时隐藏商城Tab）
  },

  onLaunch() {
    if (env.USE_CLOUD_CONTAINER && wx.cloud && typeof wx.cloud.callContainer === 'function') {
      wx.cloud.init({
        env: env.CLOUD_ENV_ID,
        traceUser: true
      });
    }
    this.configureApiEndpoint();

    // 适配导航栏
    try {
      const sys = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      const menu = wx.getMenuButtonBoundingClientRect ? wx.getMenuButtonBoundingClientRect() : null;
      this.globalData.statusBarHeight = sys.statusBarHeight || 20;
      this.globalData.navBarHeight = menu ? (menu.top - sys.statusBarHeight) * 2 + menu.height : 44;
    } catch (e) { /* ignore */ }

    // 恢复本地登录
    try {
      const token = wx.getStorageSync('uni_token');
      const account = wx.getStorageSync('uni_account');
      const profile = wx.getStorageSync('uni_profile');
      const role = wx.getStorageSync('uni_role');
      if (token && account && role) {
        this.globalData.token = token;
        this.globalData.account = account;
        this.globalData.profile = profile;
        this.globalData.currentRole = role;
      }
    } catch (e) { /* ignore */ }

    // 预取等级字典（V1-V7 渐变色/发光阴影配置）
    this.loadLevelDict();

    // 商城开关：先读本地缓存保证 Tab 即时渲染，再静默拉取最新值
    try {
      this.globalData.mallEnabled = wx.getStorageSync('mall_enabled') === true;
    } catch (e) { /* ignore */ }
    this._lastMallFetchAt = Date.now();
    this.loadMallEnabled();

    // 登录/未登录跳转：有role进对应首页，否则进 auth-entry 选择身份
    wx.setStorage({ key: 'app_launch_at', data: Date.now() });
  },

  onShow() {
    // 回到前台时重新拉取商城开关：后台改了开关后，无需重启小程序即可生效
    // 3 秒节流，避免与 onLaunch 的首次拉取重复
    const now = Date.now();
    if (now - (this._lastMallFetchAt || 0) < 3000) return;
    this._lastMallFetchAt = now;
    this.loadMallEnabled();
  },

  configureApiEndpoint() {
    let platform = '';
    try {
      const device = wx.getDeviceInfo ? wx.getDeviceInfo() : wx.getSystemInfoSync();
      platform = String(device.platform || '');
    } catch (e) { /* use device endpoint as the safer fallback */ }

    const isDevtools = platform === 'devtools';
    let host = isDevtools ? env.DEVTOOLS_HOST : env.DEVICE_HOST;
    try {
      const override = wx.getStorageSync('api_host_override');
      if (override && /^https?:\/\//.test(String(override))) host = String(override).replace(/\/+$/, '');
    } catch (e) { /* ignore invalid local override */ }

    this.globalData.isDevtools = isDevtools;
    const cloudAvailable = Boolean(wx.cloud && typeof wx.cloud.callContainer === 'function');
    this.globalData.useCloudContainer = Boolean(env.USE_CLOUD_CONTAINER && cloudAvailable);
    this.globalData.cloudEnvId = env.CLOUD_ENV_ID || '';
    this.globalData.cloudService = env.CLOUD_SERVICE || '';
    this.globalData.apiHost = host;
    this.globalData.apiUrl = host + '/api';
    this.globalData.fileBaseUrl = host;
    if (env.USE_CLOUD_CONTAINER && !cloudAvailable) {
      console.error('[network] 当前微信基础库不支持 wx.cloud.callContainer，请升级开发者工具和基础库');
    } else {
      console.info(this.globalData.useCloudContainer
        ? `[network] 云托管服务: ${this.globalData.cloudService}`
        : `[network] ${isDevtools ? '开发者工具' : '真机'}接口: ${this.globalData.apiUrl}`);
    }
  },

  // ========== 登录态存取 ==========
  saveLogin({ token, account, profile, role }) {
    this.globalData.token = token || '';
    this.globalData.account = account || null;
    this.globalData.profile = profile || null;
    this.globalData.currentRole = role || '';
    try {
      wx.setStorageSync('uni_token', token || '');
      wx.setStorageSync('uni_account', account || null);
      wx.setStorageSync('uni_profile', profile || null);
      wx.setStorageSync('uni_role', role || '');
    } catch (e) {}
  },

  clearLogin() {
    this.globalData.token = '';
    this.globalData.account = null;
    this.globalData.profile = null;
    this.globalData.currentRole = '';
    ['uni_token', 'uni_account', 'uni_profile', 'uni_role'].forEach(k => wx.removeStorageSync(k));
  },

  isLoggedIn() {
    return !!this.globalData.token && !!this.globalData.currentRole;
  },

  // Tab 页每次显示时主动同步自定义 tabBar，避免组件生命周期不触发导致选中态滞后。
  syncTabBar(page) {
    if (!page || typeof page.getTabBar !== 'function') return;
    const tabBar = page.getTabBar();
    if (tabBar && typeof tabBar.refresh === 'function') {
      tabBar.refresh();
    }
  },

  // 切换角色（调用后端 /api/auth/switch-role）
  async switchRole(role) {
    if (!this.isLoggedIn()) return { ok: false, message: '请先登录' };
    try {
      const data = await api.switchRole(role);
      this.saveLogin({
        token: data.token,
        account: this.globalData.account,
        profile: data.profile,
        role: data.role
      });
      return { ok: true, profile: data.profile, role: data.role };
    } catch (e) {
      return { ok: false, message: e.message || '切换失败' };
    }
  },

  // 拉取当前账号信息（含 roles / credit_score）
  async refreshMe() {
    try {
      const me = await api.authMe();
      this.globalData.roles = me.roles || [];
      return me;
    } catch (e) {
      return null;
    }
  },

  // 获取V等级字典（渐变色+发光徽章）
  async loadLevelDict() {
    try {
      const list = await api.getDriverLevels();
      this.globalData.levelDict = list || [];
    } catch (e) {
      this.globalData.levelDict = [];
    }
  },

  // 拉取商城模块开关；失败时保持本地缓存值，弱网/旧后端不影响救援主功能
  async loadMallEnabled() {
    const host = (this.globalData && this.globalData.apiHost) || env.DEVTOOLS_HOST || '';
    // 失败重试 1 次：覆盖冷启动竞态、本地服务未起、真机网络抖动等场景
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const data = await api.mall.enabled();
        const enabled = Boolean(data && data.enabled);
        this.globalData.mallEnabled = enabled;
        try { wx.setStorageSync('mall_enabled', enabled); } catch (e) {}
        console.info(`[mall] 商城开关：${enabled ? '开启' : '关闭'}（接口 ${host}/api/mall/enabled）`);
        this.refreshActiveTabBar();
        return enabled;
      } catch (e) {
        console.warn(`[mall] 开关拉取失败（第 ${attempt + 1} 次）：`, e && e.message, '目标主机：', host);
        if (attempt === 0) {
          await new Promise(resolve => setTimeout(resolve, 1500));
        }
      }
    }
    console.error('[mall] 开关拉取持续失败，沿用本地缓存值：', this.globalData.mallEnabled);
    return this.globalData.mallEnabled;
  },

  // 开关异步到达后刷新当前页面的自定义 tabBar，避免入口延迟一个生命周期
  refreshActiveTabBar() {
    try {
      const pages = getCurrentPages();
      const cur = pages[pages.length - 1];
      if (cur && typeof cur.getTabBar === 'function') {
        const tabBar = cur.getTabBar();
        if (tabBar && typeof tabBar.refresh === 'function') tabBar.refresh();
      }
    } catch (e) { /* ignore */ }
  },

  // 根据V等级id返回完整等级信息（含渐变色+发光色）
  getLevelInfo(levelId) {
    return (this.globalData.levelDict || []).find(l => Number(l.id) === Number(levelId)) || {
      level: 'V1', name: '新晋救援者', badge_color: '#0F766E',
      gradient_from: '#CCFBF1', gradient_to: '#99F6E4',
      glow_color: 'rgba(13,148,136,0.35)'
    };
  }
});
