/**
 * @file 内嵌视频用的本机代理：端口申请、探活、随配置启停
 * @module models/Link/Bilibili/Proxy.js
 *
 * 它替 Yunzai 去取 B 站 CDN 的视频（直连要 Referer，会被 403）。QQ 容器和 Yunzai 可能不在同一台机子上
 * （配置里的 `biliProxyHost` 就是 Yunzai 侧用来连这台机子的地址），所以监听地址必须是 0.0.0.0，
 * 不能靠「只绑回环」来防滥用。既然这个口对局域网开着，就不能让它替任何人打任意地址：
 *   1. 只认插件自己签的字（`?t=` 票据），不认 `?url=` —— 拿不到票据就构造不出要打的目标；
 *   2. 只接受 GET，路径只认 `/bili_video`；
 *   3. 目标只许 http/https、不许回环/内网 IP 字面量，重定向逐跳复查。
 */

import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { Config } from '#yiyi.components'
import { createLogger } from '#yiyi.utils'
import { H } from './Client.js'

const log = createLogger('B站')

/** 监听所有网卡：QQ 容器与 Yunzai 可能分处两台机子，绑回环会让另一台连不上（安全靠下面票据那三条） */
const LISTEN_HOST = '0.0.0.0'
const ROUTE = '/bili_video'

/** 票据有效期：够 QQ 把视频取完就行，过期自动作废 */
const TICKET_TTL_MS = 6 * 60 * 60 * 1000
/** 票据表上限：先清过期的，还满就丢最早登记的那张（老视频地址过期了本来也播不了） */
const TICKET_MAX = 500
/** 跟重定向的跳数上限（CDN 偶尔 302 到边缘节点，跟太多就成了「随便你指哪」） */
const MAX_REDIRECTS = 3

let _proxy = null

let _proxyPort = 0

/** 票据 → { target, expiresAt }：只有插件自己登记过的地址才换得到票据 */
const tickets = new Map()

const proxyPort = () => Number(Config.biliProxyPort) || 8765

/**
 * 是不是「不该由本机替它发请求」的地址：回环 / 内网 / 链路本地 / 保留段。
 * 只按字面量判断（域名都在 B 站 CDN 上，插件只给真实取回来的视频地址签票）。
 *
 * @param {string} hostname URL.hostname
 * @returns {boolean} 命中就拒
 */
function isPrivateHost (hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost')) return true

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224
  }

  /** 含冒号就当 IPv6 字面量：回环、未指定、链路本地、唯一本地、IPv4 映射一律拒 */
  if (host.includes(':')) {
    return host === '::1' || host === '::' || host.startsWith('fe80:')
      || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('::ffff:')
  }

  return false
}

/**
 * 把客户端给的地址过一遍闸门：只许 http/https，不许带账号密码，不许是内网字面量。
 *
 * @param {string} raw 原始地址
 * @returns {string} 归一后的 href；不合规给空串
 */
function normalizeTarget (raw) {
  let target
  try {
    target = new URL(String(raw || '').trim())
  } catch {
    return ''
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return ''
  if (target.username || target.password) return ''
  if (isPrivateHost(target.hostname)) return ''
  return target.href
}

/**
 * 给一个视频地址签票，并返回拼好的本机播放地址（写给消息里的 `video` 段用）。
 *
 * @param {string} raw 视频的原始地址（B 站接口返回的那条）
 * @returns {string} 本机播放地址；地址不合规时给空串，调用方跳过内嵌
 */
function proxyVideoUrl (raw) {
  const target = normalizeTarget(raw)
  if (!target) return ''

  const now = Date.now()
  for (const [key, item] of tickets) if (item.expiresAt <= now) tickets.delete(key)
  if (tickets.size >= TICKET_MAX) tickets.delete(tickets.keys().next().value)

  const ticket = randomBytes(12).toString('hex')
  tickets.set(ticket, { target, expiresAt: now + TICKET_TTL_MS })
  return `http://${Config.biliProxyHost}:${proxyPort()}${ROUTE}?t=${ticket}`
}

/**
 * 票据换目标：没票、过期票一律空串。
 *
 * @param {URL} u 请求地址
 * @returns {string} 目标 URL 或空串
 */
function ticketTarget (u) {
  const ticket = u.searchParams.get('t') || ''
  if (!ticket) return ''
  const item = tickets.get(ticket)
  if (!item) return ''
  if (item.expiresAt <= Date.now()) {
    tickets.delete(ticket)
    return ''
  }
  return item.target
}

/**
 * 拉上游：每一跳都重新过一遍 `normalizeTarget`，避免 302 把我们指到内网去。
 *
 * @param {string} target 归一后的目标地址
 * @returns {Promise<Response|null>} 最终响应；重定向不合法时给 null
 */
async function fetchTarget (target) {
  let current = target
  for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
    const r = await fetch(current, { headers: H, redirect: 'manual' })
    if (r.status < 300 || r.status >= 400) return r
    const location = r.headers.get('location')
    if (!location) return r
    const next = normalizeTarget(new URL(location, current).href)
    if (!next) return null
    current = next
  }
  return fetch(current, { headers: H, redirect: 'manual' })
}

/**
 * 内嵌视频代理现在在不在听。
 *
 * @returns {{running: boolean, port: number}} 是否在听 + 端口号
 */
function proxyStatus () {
  return { running: !!(_proxy && _proxy.listening), port: _proxyPort }
}

/**
 * 停掉内嵌视频代理并放掉端口（关掉 B站解析、或端口改号时调用）。
 *
 * @returns {boolean} 之前有在跑并已发起关闭为 true；本来就没跑为 false
 */
function stopProxy () {
  if (!_proxy) return false
  const server = _proxy
  _proxy = null
  _proxyPort = 0
  server.close(err => {
    if (err) log.warn(`代理关闭时报错：${err.message}`)
  })
  return true
}

/**
 * 按配置端口把内嵌视频代理拉起来（端口没变就复用，变了先停旧的再起新的）。
 *
 * @returns {import('node:http').Server} 代理服务实例
 */
function ensureProxy () {
  const port = proxyPort()
  if (_proxy && _proxyPort === port) return _proxy
  const switched = stopProxy()

  const server = http.createServer(async (q, s) => {
    const u = new URL(q.url, 'http://x')
    if (u.pathname !== ROUTE) return s.writeHead(404).end()
    if (q.method !== 'GET') return s.writeHead(405, { Allow: 'GET' }).end()

    const target = ticketTarget(u)
    if (!target) return s.writeHead(400).end()

    try {
      const r = await fetchTarget(target)
      if (!r) return s.writeHead(400).end()
      if (!r.ok) return s.writeHead(r.status).end()
      const headers = { 'Content-Type': r.headers.get('content-type') || 'video/mp4' }
      const length = r.headers.get('content-length')
      if (length) headers['Content-Length'] = length
      s.writeHead(200, headers)
      if (!r.body) return s.end()
      for await (const chunk of r.body) {
        if (!s.write(chunk)) await new Promise(resolve => s.once('drain', resolve))
      }
      s.end()
    } catch (err) {
      log.warn(`代理转发失败：${err.message}`)
      if (s.headersSent) s.destroy()
      else s.writeHead(500).end()
    }
  })

  server.on('error', err => {
    log.error(`代理错误：${err.message}`)
    if (_proxy === server) {
      _proxy = null
      _proxyPort = 0
    }
  })

  server.listen(port, LISTEN_HOST, () => log.mark(`视频代理${switched ? '已切换' : '已启动'}：${LISTEN_HOST}:${port}`))
  _proxy = server
  _proxyPort = port
  return _proxy
}

/**
 * 配置改了之后重新对一遍端口：端口没变就什么都不做。
 *
 * @returns {boolean} 真的换了端口并重启为 true；没在跑或端口没变为 false
 */
function refreshProxy () {
  if (!_proxy) return false
  if (_proxyPort === proxyPort()) return false
  ensureProxy()
  return true
}

Config.onConfigChange(() => {
  if (!Config.isEnabled('bilibili')) {
    if (stopProxy()) log.mark('B站解析已关闭，视频代理端口已释放')
    return
  }
  refreshProxy()
})

/** 对外出口：_proxy、_proxyPort、proxyPort、proxyStatus、stopProxy、ensureProxy、refreshProxy、proxyVideoUrl */
export { proxyStatus, stopProxy, ensureProxy, refreshProxy, proxyVideoUrl }
