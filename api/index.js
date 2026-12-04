// Vercel Serverless 包装：把 qishui-api（Express 应用）挂到 Vercel 上。
//
// 只做包装，不改上游业务逻辑：server.js / module/ / src/ 均原样引用。
// - 首次调用时调一次 constructServer() 建 app 并缓存，冷启动后复用。
// - 先做 token 鉴权，再把请求交给 Express app 处理。
// - 导出显式 handler 函数 (req, res) => ...，不依赖 module.exports = app 的隐式识别。
//
// 鉴权规则（防滥用）：
// - 仅当部署环境变量 QISHUI_API_TOKEN 设了非空值时，才校验请求头 X-Qishui-Token；
//   不匹配（缺失或错误）一律回 401，不透露是缺失还是错误、也不透露期望值。
// - 未设 QISHUI_API_TOKEN 时全部放行（本地开发不受影响）。
// - 所有路径统一校验，包括 /health。
// - 例外：OPTIONS 预检请求放行（浏览器发 CORS 预检时不会带自定义请求头，
//   且预检只返回 CORS 头、不返回任何业务数据；若拦截，浏览器端调用将无法发起）。
//   预检由包装层直接回答，不交给上游 app：上游的 Access-Control-Allow-Headers
//   没列 X-Qishui-Token，预检会拦住带 token 的浏览器直调。
// - 构建失败不缓存：一次失败的 constructServer() 不会让该实例永远 500，下次请求重试。
// - 比较用 timingSafeEqual 做常量时间比较，避免时序侧信道。
'use strict'

const crypto = require('crypto')
const { constructServer } = require('../server')

// 跨调用缓存：同一函数实例只建一次 Express app。
let appPromise = null

function getApp() {
  if (!appPromise) {
    appPromise = constructServer()
  }
  return appPromise
}

// 预检要回的 Origin，与上游 server.js 的 resolveCors 取法一致：
// CORS_ALLOW_ORIGIN（默认 `*`），多个用逗号分隔。
function corsAllowOrigin(req) {
  const origins = (process.env.CORS_ALLOW_ORIGIN || '*').split(',').map((origin) => origin.trim()).filter(Boolean)
  if (origins.includes('*')) return { origin: '*', credentials: false }
  const requestOrigin = req.headers.origin
  if (requestOrigin && origins.includes(requestOrigin)) return { origin: requestOrigin, credentials: true }
  if (!requestOrigin && origins.length === 1) return { origin: origins[0], credentials: true }
  return { origin: '', credentials: false }
}

// 常量时间比较：长度不同也先比较，避免泄露长度信息。
function tokensMatch(provided, expected) {
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

module.exports = async function handler(req, res) {
  // CORS 预检不携带自定义请求头，只返回 CORS 头，放行（见文件头注释）。
  if (req.method === 'OPTIONS') {
    const cors = corsAllowOrigin(req)
    const headers = {
      'Access-Control-Allow-Headers': 'X-Requested-With,Content-Type,Cookie,X-Qishui-Token',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Content-Type': 'application/json; charset=utf-8',
    }
    if (cors.origin) headers['Access-Control-Allow-Origin'] = cors.origin
    if (cors.credentials) headers['Access-Control-Allow-Credentials'] = 'true'
    res.writeHead(204, headers)
    res.end()
    return
  }

  const expected = (process.env.QISHUI_API_TOKEN || '').trim()
  if (expected) {
    const provided = req.headers['x-qishui-token']
    if (typeof provided !== 'string' || !tokensMatch(provided, expected)) {
      // 注意：Vercel 传给 handler 的是原生 Node res，没有 Express 的 .status().json()。
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ code: 40100, message: 'Unauthorized' }))
      return
    }
  }

  let app
  try {
    app = await getApp()
  } catch (error) {
    // 初始化失败不缓存：把 rejected promise 清掉，下次请求重试，而不是永远 500。
    appPromise = null
    console.error('qishui-api init failed', error)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ code: 50000, message: '服务器内部错误' }))
    }
    return
  }
  app(req, res)
}
