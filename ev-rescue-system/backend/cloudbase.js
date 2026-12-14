const path = require('path');
const time = require('./utils/time');

const ENV_ID = process.env.CLOUDBASE_ENV_ID || '';
const STATE_COLLECTION = process.env.CLOUDBASE_STATE_COLLECTION || 'ev_rescue_state';
const STATE_DOCUMENT = process.env.CLOUDBASE_STATE_DOCUMENT || 'primary';

// 微信云托管对象存储（底层腾讯云 COS）
// 凭证二选一：优先 CAM 静态密钥（COS_SECRET_ID/KEY）；未配置时回退容器内
// 「开放接口服务」临时密钥（http://api.weixin.qq.com/_/cos/getauth，免静态密钥）
const COS_BUCKET = process.env.COS_BUCKET || '';
const COS_REGION = process.env.COS_REGION || 'ap-shanghai';
const COS_SECRET_ID = process.env.COS_SECRET_ID || process.env.TENCENTCLOUD_SECRETID || '';
const COS_SECRET_KEY = process.env.COS_SECRET_KEY || process.env.TENCENTCLOUD_SECRETKEY || '';
const COS_TEMP_AUTH_URL = 'http://api.weixin.qq.com/_/cos/getauth';
const COS_META_ENCODE_URL = 'http://api.weixin.qq.com/_/cos/metaid/encode';

let app;
let mysqlPool;
let mysqlReady;
let cosClient;

function isEnabled() {
  return Boolean(ENV_ID || process.env.TCB_ENV);
}

function getApp() {
  if (!isEnabled()) {
    throw new Error('CLOUDBASE_ENV_ID 未配置');
  }
  if (!app) {
    const cloudbase = require('@cloudbase/node-sdk');
    const options = { env: ENV_ID || process.env.TCB_ENV };
    // 云托管为 HTTP 触发型容器，平台不会注入 TENCENTCLOUD_SECRETID/SECRETKEY，
    // 必须显式配置 CloudBase 服务端 API Key（官方环境变量名 CLOUDBASE_APIKEY，
    // 兼容历史名 EV_CLOUDBASE_APIKEY）。优先级最高的鉴权方式。
    const apiKey = process.env.CLOUDBASE_APIKEY || process.env.EV_CLOUDBASE_APIKEY;
    if (apiKey) {
      options.accessKey = apiKey;
    }
    app = cloudbase.init(options);
  }
  return app;
}

function hasMySQL() {
  return Boolean(
    process.env.MYSQL_ADDRESS &&
    process.env.MYSQL_USERNAME &&
    process.env.MYSQL_PASSWORD
  );
}

function getInitialState() {
  if (!process.env.RESCUE_INITIAL_STATE_BASE64) return null;
  return JSON.parse(
    Buffer.from(process.env.RESCUE_INITIAL_STATE_BASE64, 'base64').toString('utf8')
  );
}

async function getMySQLPool() {
  if (!mysqlPool) {
    const mysql = require('mysql2/promise');
    const [host, port] = String(process.env.MYSQL_ADDRESS).split(':');
    const database = process.env.MYSQL_DATABASE || 'ev_rescue';
    if (!/^[a-zA-Z0-9_]+$/.test(database)) {
      throw new Error('MYSQL_DATABASE 只能包含字母、数字和下划线');
    }
    const connectionOptions = {
      host,
      port: Number(port) || 3306,
      user: process.env.MYSQL_USERNAME,
      password: process.env.MYSQL_PASSWORD,
      enableKeepAlive: true,
      timezone: '+08:00'
    };
    const bootstrapConnection = await mysql.createConnection(connectionOptions);
    try {
      await bootstrapConnection.query(
        `CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
      );
    } finally {
      await bootstrapConnection.end();
    }
    mysqlPool = mysql.createPool({
      ...connectionOptions,
      database,
      connectionLimit: 3,
    });
  }
  if (!mysqlReady) {
    mysqlReady = mysqlPool.execute(`
      CREATE TABLE IF NOT EXISTS ev_rescue_state (
        state_key VARCHAR(64) PRIMARY KEY,
        payload LONGTEXT NOT NULL,
        updated_at DATETIME NOT NULL
      ) CHARACTER SET utf8mb4
    `);
  }
  await mysqlReady;
  return mysqlPool;
}

async function loadState() {
  if (hasMySQL()) {
    const pool = await getMySQLPool();
    const [rows] = await pool.execute(
      'SELECT payload FROM ev_rescue_state WHERE state_key = ? LIMIT 1',
      [STATE_DOCUMENT]
    );
    return rows[0] ? JSON.parse(rows[0].payload) : getInitialState();
  }

  let result;
  try {
    result = await getApp()
      .database()
      .collection(STATE_COLLECTION)
      .doc(STATE_DOCUMENT)
      .get();
  } catch (error) {
    if (error && error.code === 'DOCUMENT_NOT_FOUND') return null;
    throw error;
  }
  const document = result && Array.isArray(result.data) ? result.data[0] : null;
  if (!document) return getInitialState();
  return document.payload || (document.data && document.data.payload) || null;
}

async function saveState(payload) {
  if (hasMySQL()) {
    const pool = await getMySQLPool();
    await pool.execute(
      `INSERT INTO ev_rescue_state (state_key, payload, updated_at)
       VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 8 HOUR))
       ON DUPLICATE KEY UPDATE payload = VALUES(payload),
         updated_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 8 HOUR)`,
      [STATE_DOCUMENT, JSON.stringify(payload)]
    );
    return;
  }

  await getApp()
    .database()
    .collection(STATE_COLLECTION)
    .doc(STATE_DOCUMENT)
    .set({
      data: {
        payload,
        updated_at: time.nowISO()
      }
    });
}

// 容器内「开放接口服务」统一 JSON 调用（仅云托管容器内可达，自动免鉴权）
async function callOpenApi(url, options) {
  const resp = await fetch(url, options);
  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`云调用返回非 JSON（${url}）: ${text.slice(0, 200)}`);
  }
  return data;
}

// 换取对象的 x-cos-meta-fileid 元数据；缺少该元数据的文件小程序端无法访问。
// 管理端上传 openid 传空字符串。
async function getCosFileMeta(cloudPath) {
  const data = await callOpenApi(COS_META_ENCODE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      openid: '',
      bucket: COS_BUCKET,
      paths: [`/${cloudPath}`]
    })
  });
  const metas = data && data.respdata && data.respdata.x_cos_meta_field_strs;
  if (!data || data.errcode !== 0 || !Array.isArray(metas) || !metas[0]) {
    throw new Error(`获取文件元数据失败: ${JSON.stringify(data).slice(0, 300)}`);
  }
  return metas[0];
}

// 「开放接口服务」临时密钥（无静态 CAM 密钥时的回退方案）
async function getCosTempAuth() {
  const info = await callOpenApi(COS_TEMP_AUTH_URL, { method: 'GET' });
  if (!info || !info.TmpSecretId) {
    throw new Error(`获取 COS 临时密钥失败: ${JSON.stringify(info).slice(0, 300)}`);
  }
  return {
    TmpSecretId: info.TmpSecretId,
    TmpSecretKey: info.TmpSecretKey,
    SecurityToken: info.Token,
    ExpiredTime: info.ExpiredTime
  };
}

function getCosClient() {
  if (cosClient) return cosClient;
  const COS = require('cos-nodejs-sdk-v5');
  if (COS_SECRET_ID && COS_SECRET_KEY) {
    cosClient = new COS({ SecretId: COS_SECRET_ID, SecretKey: COS_SECRET_KEY });
  } else {
    // 每次请求前实时换取临时密钥，SDK 自动处理过期刷新
    cosClient = new COS({
      getAuthorization: function (options, callback) {
        getCosTempAuth()
          .then(callback)
          .catch(error => {
            console.error('[cos] 临时密钥获取失败:', error.message);
            callback({});
          });
      }
    });
  }
  return cosClient;
}

const COS_CONTENT_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp'
};

async function uploadBufferToCos(buffer, cloudPath) {
  // 元数据必须与真实对象 Key 对应，先取元数据再上传
  const fileMeta = await getCosFileMeta(cloudPath);
  const ext = path.extname(cloudPath).toLowerCase();
  await getCosClient().putObject({
    Bucket: COS_BUCKET,
    Region: COS_REGION,
    Key: cloudPath,
    Body: buffer,
    StorageClass: 'STANDARD',
    ContentType: COS_CONTENT_TYPES[ext] || 'application/octet-stream',
    Headers: { 'x-cos-meta-fileid': fileMeta }
  });
  // 与 wx.cloud.uploadFile 返回结构保持一致：cloud://<环境ID>.<存储桶名>/<对象Key>
  return `cloud://${ENV_ID}.${COS_BUCKET}/${cloudPath}`;
}

async function uploadBuffer(buffer, originalName) {
  const ext = path.extname(originalName || '').toLowerCase();
  const cloudPath = [
    'ev-rescue',
    'order-photos',
    time.dateKey(),
    `${Date.now()}-${Math.random().toString(36).slice(2, 11)}${ext}`
  ].join('/');

  if (COS_BUCKET) {
    const fileID = await uploadBufferToCos(buffer, cloudPath);
    return { fileID, cloudPath };
  }

  // 兜底：CloudBase node-sdk（需 CLOUDBASE_APIKEY，仅旧环境/本地兼容）
  const result = await getApp().uploadFile({
    cloudPath,
    fileContent: buffer
  });
  return {
    fileID: result.fileID,
    cloudPath
  };
}

module.exports = {
  envId: ENV_ID || process.env.TCB_ENV || '',
  isEnabled,
  loadState,
  saveState,
  uploadBuffer
};
