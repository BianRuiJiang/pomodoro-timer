import { createServer } from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'

// 番茄钟纯静态网关：VPS 上只监听回环地址，公网请求经 Cloudflare Tunnel 进入。
const root = resolve(process.argv[2] || '/opt/time-tracker/dist')
const port = Number(process.env.PORT || 8787)
const upstream = process.env.SUPABASE_UPSTREAM?.replace(/\/+$/, '')
const proxyPrefix = '/supabase'

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
}

const hopHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
])

function sendText(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(body)
}

function sendRawText(socket, status, body) {
  socket.write(`HTTP/1.1 ${status}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => resolveBody(Buffer.concat(chunks)))
    req.on('error', rejectBody)
  })
}

function safeFilePath(pathname) {
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  const target = normalize(join(root, decoded))
  if (target !== root && !target.startsWith(`${root}${sep}`)) return null
  if (!existsSync(target)) return null
  const stat = statSync(target)
  if (stat.isDirectory()) return join(target, 'index.html')
  return target
}

function serveFile(req, res, pathname) {
  const file = safeFilePath(pathname) || join(root, 'index.html')
  if (!existsSync(file)) return sendText(res, 404, '页面不存在')
  const extension = extname(file).toLowerCase()
  const immutable = file.includes(`${sep}assets${sep}`)
  const baseHeaders = {
    'content-type': contentTypes[extension] || 'application/octet-stream',
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  }
  if (req.method === 'HEAD') {
    res.writeHead(204, baseHeaders)
    return res.end()
  }
  // 音频支持 Range 请求，浏览器可以按需加载和拖动进度，不必一次下载整首歌。
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
  const fileSize = statSync(file).size
  if (range) {
    const start = Number(range[1] || 0)
    const end = range[2] ? Math.min(Number(range[2]), fileSize - 1) : fileSize - 1
    if (Number.isNaN(start) || start > end || start >= fileSize) {
      res.writeHead(416, { 'content-range': `bytes */${fileSize}` })
      return res.end()
    }
    res.writeHead(206, {
      ...baseHeaders,
      'content-range': `bytes ${start}-${end}/${fileSize}`,
      'content-length': end - start + 1,
      'accept-ranges': 'bytes',
    })
    return createReadStream(file, { start, end }).pipe(res)
  }
  res.writeHead(200, { ...baseHeaders, 'accept-ranges': 'bytes', 'content-length': fileSize })
  createReadStream(file).pipe(res)
}

function targetUrl(req) {
  const path = req.url || '/'
  return `${upstream}${path.slice(proxyPrefix.length) || '/'}`
}

function forwardedHeaders(req, { websocket = false } = {}) {
  const headers = {}
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const key = req.rawHeaders[index].toLowerCase()
    const value = req.rawHeaders[index + 1]
    if (!hopHeaders.has(key) && key !== 'host' && key !== 'content-length') headers[key] = value
  }
  const target = new URL(upstream)
  headers.host = target.host
  headers['accept-encoding'] = 'identity'
  headers['x-forwarded-for'] = req.socket.remoteAddress || ''
  headers['x-forwarded-proto'] = 'https'
  headers['x-forwarded-host'] = req.headers['x-forwarded-host'] || req.headers.host || ''
  if (websocket) {
    // WebSocket 握手依赖这些头，不能按普通 hop-by-hop 头删除。
    for (const key of [
      'upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version',
      'sec-websocket-protocol', 'sec-websocket-extensions',
    ]) {
      if (req.headers[key]) headers[key] = req.headers[key]
    }
  }
  return headers
}

async function proxyRequest(req, res) {
  if (!upstream) return sendText(res, 503, '数据库网关未配置')
  try {
    const body = ['GET', 'HEAD'].includes(req.method || '') ? undefined : await readBody(req)
    const response = await fetch(targetUrl(req), {
      method: req.method,
      headers: forwardedHeaders(req),
      body: body && body.byteLength > 0 ? Buffer.from(body) : undefined,
    })
    const headers = {}
    for (const [key, value] of response.headers.entries()) {
      const name = key.toLowerCase()
      const isEdgeHeader = name.startsWith('cf-') || ['server', 'alt-svc'].includes(name)
      // Supabase 偶尔返回异常拆分的 Cookie 头；应用登录态保存在 localStorage，可安全丢弃。
      if (!hopHeaders.has(name) && !isEdgeHeader && name !== 'set-cookie' && name !== 'content-encoding') {
        headers[key] = value
      }
    }
    const payload = Buffer.from(await response.arrayBuffer())
    res.writeHead(response.status, headers)
    res.end(payload)
  } catch (error) {
    console.error('数据库代理失败', error)
    sendText(res, 502, '数据库暂时不可用')
  }
}

function proxyUpgrade(req, socket, head) {
  if (!upstream) return socket.destroy()
  const url = new URL(targetUrl(req))
  const requester = url.protocol === 'http:' ? httpRequest : httpsRequest
  const upstreamRequest = requester({
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port,
    path: `${url.pathname}${url.search}`,
    method: 'GET',
    headers: forwardedHeaders(req, { websocket: true }),
  })

  upstreamRequest.on('upgrade', (upgradeResponse, upstreamSocket, upgradeHead) => {
    const lines = [`HTTP/1.1 ${upgradeResponse.statusCode} ${upgradeResponse.statusMessage || ''}`]
    for (const [key, value] of Object.entries(upgradeResponse.headers)) {
      const name = key.toLowerCase()
      // WebSocket 回包必须保留 Upgrade/Connection，否则部分客户端会拒绝连接。
      const requiredWebSocketHeader = ['upgrade', 'connection'].includes(name)
      if ((requiredWebSocketHeader || !hopHeaders.has(name)) &&
        name !== 'content-length' && name !== 'set-cookie') {
        for (const item of Array.isArray(value) ? value : [value]) lines.push(`${key}: ${item}`)
      }
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`)
    socket.write(head)
    upstreamSocket.pipe(socket)
    socket.pipe(upstreamSocket)
    const close = () => {
      socket.destroy()
      upstreamSocket.destroy()
    }
    socket.on('error', close)
    upstreamSocket.on('error', close)
    socket.on('close', close)
    upstreamSocket.on('close', close)
  })

  upstreamRequest.on('response', (response) => {
    sendRawText(socket, response.statusCode || 502, '实时连接升级失败')
    socket.destroy()
  })
  upstreamRequest.on('error', (error) => {
    console.error('实时连接代理失败', error)
    socket.destroy()
  })
  upstreamRequest.end()
}

if (!existsSync(join(root, 'index.html'))) {
  console.error(`找不到静态文件：${join(root, 'index.html')}`)
  process.exit(1)
}

createServer(async (req, res) => {
  const pathname = (req.url || '/').split('?')[0]
  if (pathname === '/healthz') return sendText(res, 200, 'ok')
  if (pathname === proxyPrefix || pathname.startsWith(`${proxyPrefix}/`)) return proxyRequest(req, res)
  return serveFile(req, res, pathname)
})
  .on('upgrade', (req, socket, head) => {
    const pathname = (req.url || '/').split('?')[0]
    if (pathname === proxyPrefix || pathname.startsWith(`${proxyPrefix}/`)) proxyUpgrade(req, socket, head)
    else socket.destroy()
  })
  .on('clientError', (_error, socket) => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'))
  .listen(port, '127.0.0.1', () => {
    console.log(`番茄钟静态服务已启动：127.0.0.1:${port}`)
  })
