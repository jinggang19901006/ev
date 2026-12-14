// utils/api.js
// 统一版小程序API封装，覆盖：
//   - /api/auth/*       需求1+2：统一认证 + 注册/登录分离 + 角色选择
//   - /api/cards/*      需求4：服务卡闭环（我的/核销/分配记录）
//   - /api/payments/*   需求5：押金+尾款+服务卡抵扣+信用积分
//   - /api/dispatch/*   需求3：推荐司机 + 等级字典 + 权重
//   - 原有接口 /api/user /api/driver /api/orders /api/config

const env = require('../config/env.js');
const BASE_URL = env.DEVTOOLS_HOST + '/api';
const FILE_BASE_URL = env.DEVTOOLS_HOST;

function getBaseUrl() {
  const app = getApp ? getApp() : null;
  return (app && app.globalData && app.globalData.apiUrl) || BASE_URL;
}

function getFileBaseUrl() {
  const app = getApp ? getApp() : null;
  return (app && app.globalData && app.globalData.fileBaseUrl) || FILE_BASE_URL;
}

function useCloudContainer() {
  return Boolean(
    env.USE_CLOUD_CONTAINER &&
    wx.cloud &&
    typeof wx.cloud.callContainer === 'function'
  );
}

const request = (path, options = {}) => {
  const app = getApp ? getApp() : null;
  const token = (app && app.globalData && app.globalData.token) || '';
  options.header = Object.assign({
    'content-type': 'application/json',
    Authorization: token ? `Bearer ${token}` : ''
  }, options.header || {});
  options.timeout = options.timeout || 15000;
  const showLoading = options.showLoading !== false;
  // silent：静默请求（如启动时会话验活），不弹任何 Toast，错误仍 reject 由调用方自行处理
  const silent = options.silent === true;
  const cloudMode = Boolean(env.USE_CLOUD_CONTAINER);
  const cloudAvailable = useCloudContainer();

  return new Promise((resolve, reject) => {
    if (showLoading) wx.showLoading && wx.showLoading({ title: '加载中', mask: true });
    // 云托管最小实例数为 0 时，空闲后首个请求会触发冷启动，可能超过 callContainer 15s 上限；
    // 对幂等 GET 的超时/连接失败自动重试 1 次，重试时实例通常已就绪。POST 不重试，避免下单/支付重复提交。
    let attempt = 0;
    const method = String(options.method || 'GET').toUpperCase();
    const maxRetry = (cloudMode && method === 'GET') ? 1 : 0;

    const handleFail = err => {
      const errMsg = (err && err.errMsg) || (err && err.message) || '';
      const isColdStartLike = /timeout|callContainer:fail/i.test(String(errMsg));
      if (cloudMode && attempt < maxRetry && isColdStartLike) {
        attempt += 1;
        console.warn(`[network] 云托管调用失败，第 ${attempt} 次重试:`, '/api' + path, errMsg);
        setTimeout(runRequest, 1500);
        return;
      }
      if (showLoading) wx.hideLoading && wx.hideLoading();
      const isDevtools = !!(app && app.globalData && app.globalData.isDevtools);
      const host = (app && app.globalData && app.globalData.apiHost) || getBaseUrl();
      const message = cloudMode
        ? '云托管服务连接失败，请稍后重试'
        : (isDevtools
          ? '无法连接本地服务，请确认后端已启动'
          : '无法连接服务，请确认手机与电脑连接同一WiFi');
      const target = cloudMode
        ? `cloud://${env.CLOUD_ENV_ID}/${env.CLOUD_SERVICE}/api${path}`
        : getBaseUrl() + path;
      console.error('[network] request failed:', target, err);
      if (!silent) wx.showToast && wx.showToast({ title: message, icon: 'none', duration: 3000 });
      const error = new Error(message);
      error.cause = err;
      error.apiHost = host;
      error.networkError = true;
      reject(error);
    };

    const requestOptions = {
      method: options.method || 'GET',
      data: options.data,
      header: options.header,
      timeout: options.timeout,
      success(res) {
        if (showLoading) wx.hideLoading && wx.hideLoading();
        const body = res.data || {};
        // 非 JSON 响应（如旧版本缺失路由时 Express 返回的 404 HTML、网关错误页）
        // 不能按业务报文处理，否则只会给出笼统的“请求失败”，掩盖版本未部署的真因
        if (typeof body !== 'object' || Array.isArray(body)) {
          const msg = `服务响应异常(HTTP ${res.statusCode})，接口可能尚未发布，请稍后重试或联系管理员`;
          if (!silent) wx.showToast && wx.showToast({ title: msg, icon: 'none', duration: 3000 });
          console.error('[network] non-json response:', '/api' + path, res.statusCode, String(body).slice(0, 120));
          const error = new Error(msg);
          error.statusCode = res.statusCode;
          return reject(error);
        }
        if (res.statusCode === 401 || body.code === 401) {
          // 会话失效：完整清退本地登录态（token/account/profile/role），避免死会话残留
          if (app && typeof app.clearLogin === 'function') {
            app.clearLogin();
          } else {
            try { wx.removeStorageSync('uni_token'); } catch (e) {}
          }
          if (!silent) wx.showToast && wx.showToast({ title: '登录状态已过期，请重新登录', icon: 'none' });
          const authError = new Error(body.message || '登录过期');
          authError.statusCode = 401;
          authError.authExpired = true;
          return reject(authError);
        }
        if (body.code !== 0) {
          if (!silent) wx.showToast && wx.showToast({ title: body.message || '请求失败', icon: 'none' });
          const bizError = new Error(body.message || '请求失败');
          bizError.code = body.code;
          // 透传后端的下一步建议（如 suggestNext:'register'），供登录页决定跳注册还是重试
          bizError.suggestNext = body.suggestNext || '';
          // 透传业务数据（如支付 need_bind_openid 标记），供调用方做分支处理
          bizError.data = body.data || null;
          return reject(bizError);
        }
        resolve(body.data);
      },
      fail: handleFail
    };

    if (cloudMode && !cloudAvailable) {
      handleFail(new Error('当前微信基础库不支持 wx.cloud.callContainer'));
      return;
    }

    function runRequest() {
      if (cloudMode) {
        const cloudEnvId = (app && app.globalData && app.globalData.cloudEnvId) || env.CLOUD_ENV_ID;
        const cloudService = (app && app.globalData && app.globalData.cloudService) || env.CLOUD_SERVICE;
        wx.cloud.callContainer(Object.assign({}, requestOptions, {
          config: { env: cloudEnvId },
          path: '/api' + path,
          header: Object.assign({}, requestOptions.header, {
            'X-WX-SERVICE': cloudService
          })
        }));
      } else {
        wx.request(Object.assign({}, requestOptions, {
          url: getBaseUrl() + path
        }));
      }
    }
    runRequest();
  });
};

/** 相对路径图片转完整URL */
function resolveImageUrl(url) {
  if (!url) return '';
  if (/^(https?:|cloud:|wxfile:)/.test(String(url))) return url;
  return getFileBaseUrl() + (url.startsWith('/') ? '' : '/') + url;
}

async function resolveImageUrlForDisplay(url) {
  const resolved = resolveImageUrl(url);
  if (!String(resolved).startsWith('cloud://') || !wx.cloud) return resolved;
  const result = await wx.cloud.getTempFileURL({ fileList: [resolved] });
  const file = result && result.fileList && result.fileList[0];
  return (file && file.tempFileURL) || resolved;
}

/** 上传图片到后端 /api/orders/upload */
function uploadImage(filePath) {
  const app = getApp ? getApp() : null;
  // 兼容：storage token 双别名（uni_token / token）
  const token = (app && app.globalData && app.globalData.token)
    || wx.getStorageSync('uni_token')
    || wx.getStorageSync('token')
    || '';
  if (useCloudContainer()) {
    const extensionMatch = String(filePath).match(/\.(jpe?g|png|webp)(?:\?.*)?$/i);
    const ext = extensionMatch ? `.${extensionMatch[1].toLowerCase()}` : '.jpg';
    return new Promise((resolve, reject) => {
      wx.getFileSystemManager().readFile({
        filePath,
        encoding: 'base64',
        success(result) {
          request('/orders/upload-base64', {
            method: 'POST',
            data: { base64: result.data, ext }
          }).then(resolve).catch(reject);
        },
        fail(error) {
          wx.showToast && wx.showToast({ title: '读取图片失败', icon: 'none' });
          reject(error);
        }
      });
    });
  }

  return new Promise((resolve, reject) => {
    wx.uploadFile({
      url: getBaseUrl() + '/orders/upload',
      filePath,
      // ⚠️ 必须与后端 multer upload.single('photo') 的字段名一致！
      // 前值 name='file' 会导致 multer 抛 500「服务器内部错误」req.file=undefined
      name: 'photo',
      header: { Authorization: token ? `Bearer ${token}` : '' },
      success(r) {
        try {
          const body = JSON.parse(r.data);
          if (body.code !== 0) return reject(new Error(body.message));
          resolve(body.data);
        } catch (e) { reject(e); }
      },
      fail(err) {
        const app = getApp ? getApp() : null;
        const isDevtools = !!(app && app.globalData && app.globalData.isDevtools);
        const message = isDevtools
          ? '上传失败，请确认后端已启动'
          : '上传失败，请确认手机与电脑连接同一WiFi';
        console.error('[network] upload failed:', getBaseUrl() + '/orders/upload', err);
        wx.showToast && wx.showToast({ title: message, icon: 'none', duration: 3000 });
        reject(new Error(message));
      }
    });
  });
}

// =====================================================
// 1) 统一认证接口（需求1+2）
// =====================================================
const auth = {
  checkAccount: (params) => request('/auth/check-account' + toQuery(params), { method: 'GET' }),
  sendSms: (phone, scene = 'login') => request('/auth/send-sms', { method: 'POST', data: { phone, scene } }),
  // 老用户登录（role=user/driver）
  loginBySms: ({ phone, code, role, wx_code }) => request('/auth/login-by-sms', { method: 'POST', data: { phone, code, role, wx_code } }),
  loginByWx: (code, role) => request('/auth/login-by-wx', { method: 'POST', data: { code, role } }),
  // 微信手机号一键登录/注册（getPhoneNumber 回调 code，无需短信验证码）
  loginByPhone: ({ phoneCode, loginCode, role, devPhone, nickname }) =>
    request('/auth/login-by-phone', { method: 'POST', data: { phoneCode, loginCode, role, devPhone, nickname } }),
  // 新用户注册（先校验验证码→再入库→返回token）
  register: (body) => request('/auth/register', { method: 'POST', data: body }),
  switchRole: (role) => request('/auth/switch-role', { method: 'POST', data: { role } }),
  // 登录后更新微信头像/昵称（同步账号与当前角色资料）
  updateProfile: (data) => request('/auth/profile', { method: 'POST', data }),
  // opts 可传 { silent: true } 用于启动时静默验活
  me: (opts) => request('/auth/me', Object.assign({ method: 'GET' }, opts || {}))
};

// =====================================================
// 2) 配置/定价/等级字典
// =====================================================
const config = {
  pricing: () => request('/config/pricing', { method: 'GET' }),
  serviceInfo: () => request('/config/service-info', { method: 'GET' }),
  dispatchWeights: () => request('/dispatch/weights', { method: 'GET' }),
  driverLevels: () => request('/dispatch/levels', { method: 'GET' }),
  dispatchRecommend: (body) => request('/dispatch/recommend', { method: 'POST', data: body })
};

// =====================================================
// 3) 订单 + 价格预估 + 押金/尾款支付
// =====================================================
const orders = {
  estimate: (body) => request('/orders/estimate', { method: 'POST', data: body }),
  create: (body) => request('/orders/create', { method: 'POST', data: body }),
  active: () => request('/orders/active', { method: 'GET' }),
  detail: (id) => request('/orders/' + id, { method: 'GET' }),
  cancel: (id) => request('/orders/cancel/' + id, { method: 'POST' }),
  payOld: (id) => request('/orders/pay/' + id, { method: 'POST' }),  // 兼容旧版本(模拟支付)
  rate: (id, rating, comment) => request('/orders/rate/' + id, { method: 'POST', data: { rating, comment } }),
  upload: uploadImage
};

const user = {
  login: (body) => request('/user/login', { method: 'POST', data: body }), // 兼容旧openid登录
  info: () => request('/user/info', { method: 'GET' }),
  orders: (page = 1, pageSize = 20) => request('/user/orders' + toQuery({ page, pageSize }), { method: 'GET' }),
  cardsOld: () => request('/user/cards', { method: 'GET' })
};

const driver = {
  login: (body) => request('/driver/login', { method: 'POST', data: body }),
  info: () => request('/driver/info', { method: 'GET' }),
  updateLocation: (body) => request('/driver/location', { method: 'POST', data: body, showLoading: false }),
  updateStatus: (status) => request('/driver/status', { method: 'POST', data: { status } }),
  pendingOrders: () => request('/driver/pending-orders', { method: 'GET' }),
  activeOrder: () => request('/driver/active-order', { method: 'GET' }),
  accept: (orderId) => request('/driver/accept/' + orderId, { method: 'POST' }),
  updateOrderStatus: (orderId, body) => request('/driver/update-status/' + orderId, { method: 'POST', data: body }),
  orders: (page = 1, pageSize = 20) => request('/driver/orders' + toQuery({ page, pageSize }), { method: 'GET' }),
  earnings: () => request('/driver/earnings', { method: 'GET' }),
  wallet: () => request('/driver/wallet', { method: 'GET' }),
  withdraw: (body) => request('/driver/withdraw', { method: 'POST', data: body })
};

// =====================================================
// 4) 服务卡闭环（需求4）
// =====================================================
const cards = {
  mine: () => request('/cards/mine', { method: 'GET' }),
  checkAvailable: (id, query) => request(`/cards/${id}/check-available` + toQuery(query), { method: 'GET' }),
  redeem: (id, orderId) => request(`/cards/${id}/redeem`, { method: 'POST', data: { order_id: orderId } }),
  usagesMine: () => request('/cards/usages/mine', { method: 'GET' })
};

// =====================================================
// 5) 支付防逃单（需求5）：押金+尾款+退款+信用积分
// =====================================================
const payments = {
  summary: (orderId) => request(`/payments/order/${orderId}/summary`, { method: 'GET' }),
  // mode: 'wechat' 真实微信支付（默认）；'mock' 仅本地联调
  payDeposit: (orderId, mode = 'wechat', pay_type = 'wechat') => request(`/payments/order/${orderId}/deposit`, { method: 'POST', data: { mode, pay_type } }),
  payFinal: (orderId, opts = {}) => request(`/payments/order/${orderId}/final`, { method: 'POST', data: { mode: 'wechat', pay_type: 'wechat', ...opts } }),
  // 支付前补绑 openid（短信注册用户首次微信支付时）
  bindOpenid: (code) => request('/payments/bind-openid', { method: 'POST', data: { code } }),
  // 支付完成后主动对账，防止回调延迟
  syncOrder: (orderId) => request(`/payments/order/${orderId}/sync`, { method: 'POST' }),
  refundDeposit: (orderId, reason) => request(`/payments/order/${orderId}/refund`, { method: 'POST', data: { reason } }),
  recordsMine: (page = 1, pageSize = 20) => request('/payments/records/mine' + toQuery({ page, pageSize }), { method: 'GET' }),
  // 管理端：手动跑逃单扫描
  adminRunEscape: () => request('/payments/admin/run-escape-job', { method: 'POST' }),
  adminRecords: (page, pageSize, params) => request('/payments/admin/records' + toQuery({ page, pageSize, ...params }), { method: 'GET' }),
  adminCredit: (userId) => request(`/payments/admin/credit/${userId}`, { method: 'GET' }),
  adminCreditAdjust: (body) => request('/payments/admin/credit/adjust', { method: 'POST', data: body })
};

// =====================================================
// 6) 签到积分 + 支付抵扣（规则后台可控）
// =====================================================
const points = {
  signInfo: () => request('/points/info', { method: 'GET' }),
  sign: () => request('/points/sign', { method: 'POST' }),
  records: (page = 1, pageSize = 20, changeType = '') =>
    request('/points/records' + toQuery({ page, pageSize, change_type: changeType }), { method: 'GET' }),
  // 抵扣试算：优先按订单，其次按金额；usePoints 不传时服务端返回最大可抵方案
  quoteByOrder: (orderId, usePoints) =>
    request('/points/quote' + toQuery({ order_id: orderId, use_points: usePoints }), { method: 'GET' }),
  quoteByAmount: (amount, usePoints) =>
    request('/points/quote' + toQuery({ amount, use_points: usePoints }), { method: 'GET' })
};

// =====================================================
// 7) 商城模块（/api/mall/*）：商品/地址/订单/支付
// =====================================================
const mall = {
  // 模块开关（公开接口，不弹登录）
  enabled: () => request('/mall/enabled', { method: 'GET', showLoading: false, silent: true }),
  // 商品
  products: (params) => request('/mall/products' + toQuery(params), { method: 'GET' }),
  categories: () => request('/mall/categories', { method: 'GET', showLoading: false }),
  productDetail: (id) => request('/mall/products/' + id, { method: 'GET' }),
  // 收货地址
  addresses: () => request('/mall/addresses', { method: 'GET' }),
  createAddress: (body) => request('/mall/addresses', { method: 'POST', data: body }),
  updateAddress: (id, body) => request('/mall/addresses/' + id, { method: 'PUT', data: body }),
  deleteAddress: (id) => request('/mall/addresses/' + id, { method: 'DELETE' }),
  setDefaultAddress: (id) => request('/mall/addresses/' + id + '/default', { method: 'POST' }),
  // 订单
  createOrder: (body) => request('/mall/orders', { method: 'POST', data: body }),
  orders: (params) => request('/mall/orders' + toQuery(params), { method: 'GET' }),
  orderDetail: (id) => request('/mall/orders/' + id, { method: 'GET' }),
  cancelOrder: (id, reason) => request('/mall/orders/' + id + '/cancel', { method: 'POST', data: { reason } }),
  confirmOrder: (id) => request('/mall/orders/' + id + '/confirm', { method: 'POST' }),
  payOrder: (id, mode = 'wechat') => request('/mall/orders/' + id + '/pay', { method: 'POST', data: { mode } }),
  syncOrder: (id) => request('/mall/orders/' + id + '/sync', { method: 'POST', showLoading: false, silent: true })
};

// =====================================================
// 8) 后台管理 /api/cards/admin 调用（可复用给司机客服H5场景）
// =====================================================
const adminCards = {
  list: (params) => request('/cards/admin/list' + toQuery(params), { method: 'GET' }),
  create: (body) => request('/cards/admin/create', { method: 'POST', data: body }),
  allocate: (id, body) => request(`/cards/admin/${id}/allocate`, { method: 'POST', data: body }),
  batchAllocate: (body) => request('/cards/admin/batch-allocate', { method: 'POST', data: body }),
  usages: () => request('/cards/admin/usages', { method: 'GET' }),
  allocations: () => request('/cards/admin/allocations', { method: 'GET' })
};

// =====================================================
// 9) 首页地图：按视野拉取在线司机（公开接口）
// =====================================================
const dispatch = {
  // params: { lat, lng, radiusKm, limit }
  nearbyDrivers: (params) => request('/dispatch/nearby-drivers' + toQuery(params), {
    method: 'GET', showLoading: false, silent: true
  })
};

// utils
function toQuery(obj) {
  if (!obj) return '';
  const list = [];
  Object.keys(obj).forEach(k => {
    const v = obj[k];
    if (v === undefined || v === null || v === '') return;
    list.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  });
  if (!list.length) return '';
  return '?' + list.join('&');
}

module.exports = {
  BASE_URL, FILE_BASE_URL, request, resolveImageUrl, resolveImageUrlForDisplay, uploadImage,
  auth, config, orders, user, driver, cards, payments, adminCards, points, mall, dispatch,
  // 旧命名兼容
  checkAccount: auth.checkAccount,
  sendSms: auth.sendSms,
  loginBySms: auth.loginBySms,
  loginByWx: auth.loginByWx,
  loginByPhone: auth.loginByPhone,
  register: auth.register,
  switchRole: auth.switchRole,
  updateProfile: auth.updateProfile,
  authMe: auth.me,
  getDriverLevels: config.driverLevels,
  getPricing: config.pricing,
  getServiceInfo: config.serviceInfo
};
