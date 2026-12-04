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

// 常量时间比较：长度不同也先比较，避免泄露长度信息。
function tokensMatch(provided, expected) {
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

module.exports = async function handler(req, res) {
  // CORS 预检不携带自定义请求头，只返回 CORS 头，放行（见文件头注释）。
  if (req.method !== 'OPTIONS') {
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
  }

  try {
    const app = await getApp()
    app(req, res)
  } catch (error) {
    console.error('qishui-api init failed', error)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ code: 50000, message: '服务器内部错误' }))
    }
  }
}
