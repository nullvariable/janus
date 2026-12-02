import { mkdir, chmod, mkdtemp, writeFile, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createServer } from 'node:http'
import { connect, isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { authenticate, makeWhoIs, resolvePeer, verifyService, type TsnetConfig, type WhoIs } from './tailscale-auth.js'

const log = (message: string) => console.error(`[mattermost-channel] ${message}`)
export function localAPI(socket: string) {
  return async (path: string): Promise<any> => {
    const response = await fetch(`http://local-tailscaled.sock${path}`, {
      unix: socket, signal: AbortSignal.timeout(5000), redirect: 'error',
    })
    if (!response.ok) throw new Error(`Tailscale LocalAPI failed (${response.status})`)
    return response.json()
  }
}

// LocalAPI's documented ts-dial upgrade routes bytes through this child node.
export function dial(socketPath: string, ip: string, port: number): Promise<Duplex> {
  if (!isIP(ip) || !Number.isInteger(port) || port < 1 || port > 65535) return Promise.reject(new Error('Invalid tailnet dial destination'))
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    let buffer = Buffer.alloc(0)
    const fail = () => { socket.destroy(); reject(new Error('Tailnet dial failed or timed out')) }
    socket.setTimeout(10000, fail)
    socket.once('error', fail)
    socket.once('end', fail)
    socket.once('connect', () => socket.write(
      `POST /localapi/v0/dial HTTP/1.1\r\nHost: local-tailscaled.sock\r\nConnection: upgrade\r\nUpgrade: ts-dial\r\nDial-Host: ${ip}\r\nDial-Port: ${port}\r\nDial-Network: tcp\r\nContent-Length: 0\r\n\r\n`,
    ))
    const onData = (data: Buffer) => {
      buffer = Buffer.concat([buffer, data])
      const end = buffer.indexOf('\r\n\r\n')
      if (end < 0) { if (buffer.length > 8192) fail(); return }
      const headers = buffer.subarray(0, end).toString('ascii')
      if (end > 8192 || !/^HTTP\/1\.[01] 101 /.test(headers) || !/\r\nupgrade: ts-dial(?:\r\n|$)/i.test(headers)) { fail(); return }
      socket.pause()
      socket.removeListener('data', onData)
      socket.removeListener('end', fail)
      socket.setTimeout(0)
      const remaining = buffer.subarray(end + 4)
      if (remaining.length) socket.unshift(remaining)
      resolve(socket)
    }
    socket.on('data', onData)
  })
}

export async function serviceProxy(url: string, expected: string, local: (path: string) => Promise<any>, whois: WhoIs,
  connect: (ip: string, port: number) => Promise<Duplex>, report = log) {
  const target = new URL(url)
  if (target.protocol !== 'https:' || target.username || target.password) throw new Error('TSNET service auth requires an HTTPS Mattermost URL without credentials')
  const port = Number(target.port || 443)
  const ip = resolvePeer(await local('/localapi/v0/status'), target.hostname)
  let identity
  try { identity = await verifyService(ip, expected, whois) }
  catch { report('[tsnet] Mattermost device verification failed; refusing startup'); throw new Error('Mattermost tailnet device verification failed') }
  const pinnedID = identity.id
  const sockets = new Set<Duplex>()
  const proxy = createServer((_req, res) => { res.writeHead(403); res.end() })
  proxy.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  proxy.on('connect', async (req, client, head) => {
    let upstream: Duplex | undefined
    try {
      if (req.url !== `${target.hostname}:${port}`) throw new Error('Unexpected proxy destination')
      await verifyService(ip, expected, whois, pinnedID)
      upstream = await connect(ip, port)
      // Recheck after dial before releasing any application bytes.
      await verifyService(ip, expected, whois, pinnedID)
      if (client.destroyed) { upstream.destroy(); return }
      sockets.add(upstream)
      const remote = upstream
      remote.on('close', () => { sockets.delete(remote); client.destroy() })
      remote.on('error', () => client.destroy())
      client.on('error', () => remote.destroy())
      client.on('close', () => remote.destroy())
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) remote.write(head)
      client.pipe(remote).pipe(client)
    } catch {
      upstream?.destroy()
      report('[tsnet] Mattermost connection denied: device verification or tailnet dial failed')
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    }
  })
  await new Promise<void>((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve) })
  const address = proxy.address() as { port: number }
  return { url: `http://127.0.0.1:${address.port}`, close() { for (const socket of sockets) socket.destroy(); proxy.close() } }
}

export function mcpListener(whois: WhoIs, rules: string[], createMcp: () => Server, report = log) {
  const sessions = new Map<string, { id: string; transport: WebStandardStreamableHTTPServerTransport; server: Server }>()
  const http = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, maxRequestBodySize: 1024 * 1024,
    async fetch(req) {
      const identity = await authenticate(req.headers, whois, rules, report)
      if (!identity) return new Response('Forbidden', { status: 403 })
      if (new URL(req.url).pathname !== '/mcp') return new Response('Not found', { status: 404 })
      // Browser-origin requests are not supported; prevent ambient browser access.
      if (req.headers.has('origin')) return new Response('Forbidden', { status: 403 })
      const sessionID = req.headers.get('mcp-session-id')
      if (sessionID) {
        const session = sessions.get(sessionID)
        if (!session || session.id !== identity.id) return new Response('Unknown session', { status: 404 })
        return session.transport.handleRequest(req)
      }
      if (req.method !== 'POST') return new Response('Session required', { status: 400 })
      if (sessions.size >= 128) return new Response('Too many sessions', { status: 503 })
      const server = createMcp()
      let registered: string | undefined
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized(id) { registered = id; sessions.set(id, { id: identity.id, transport, server }) },
        onsessionclosed(id) { sessions.delete(id); void server.close() },
      })
      try {
        await server.connect(transport)
        const response = await transport.handleRequest(req)
        if (!registered) await server.close()
        return response
      } catch {
        if (registered) sessions.delete(registered)
        await server.close()
        return new Response('MCP request failed', { status: 400 })
      }
    },
  })
  return { port: http.port, async close() { http.stop(true); await Promise.all([...sessions.values()].map(s => s.server.close())); sessions.clear() } }
}

export interface NodeRuntime {
  local: (path: string) => Promise<any>
  whois: WhoIs
  socket: string
  serve: (port: number, localPort: number) => Promise<void>
  close: () => Promise<void>
}
export async function startNode(config: TsnetConfig): Promise<NodeRuntime> {
  const stateDir = resolve(config.stateDir)
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  await chmod(stateDir, 0o700)
  const lock = join(stateDir, 'owner.lock')
  await mkdir(lock, { mode: 0o700 }) // refuse shared state, including stale locks
  let child: ReturnType<typeof Bun.spawn> | undefined
  let stopping = false
  const socket = join(stateDir, 'tailscaled.sock')
  const env = { PATH: process.env.PATH, HOME: stateDir, XDG_CACHE_HOME: stateDir }
  async function command(args: string[]) {
    const proc = Bun.spawn(['tailscale', `--socket=${socket}`, ...args], { env, stdout: 'ignore', stderr: 'ignore' })
    const timer = setTimeout(() => proc.kill('SIGKILL'), 35000)
    try { if (await proc.exited !== 0) throw new Error('Tailscale command failed; check key, ACLs, HTTPS availability and binary version') }
    finally { clearTimeout(timer) }
  }
  const close = async () => {
    if (stopping) return
    stopping = true
    if (child) {
      child.kill()
      const timer = setTimeout(() => child?.kill('SIGKILL'), 3000)
      await child.exited
      clearTimeout(timer)
    }
    await rm(lock, { recursive: true, force: true })
  }
  try {
    const stateFile = join(stateDir, 'tailscaled.state')
    // Check before tailscaled can create state. Existing state is always treated
    // conservatively, even if a previous join may not have completed.
    const freshState = await stat(stateFile).then(() => false, error => {
      if (error.code === 'ENOENT') return true
      throw error
    })
    child = Bun.spawn(['tailscaled', '--tun=userspace-networking', `--state=${stateFile}`,
      `--statedir=${stateDir}`, `--socket=${socket}`, '--port=0', '--no-logs-no-support'], { env, stdout: 'ignore', stderr: 'ignore' })
    const local = localAPI(socket)
    let ready = false
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error('Child tailscaled exited during startup')
      try { await local('/localapi/v0/status'); ready = true; break } catch {}
      await Bun.sleep(100)
    }
    if (!ready) throw new Error('Child tailscaled LocalAPI did not become ready')
    // Clear persisted Serve/Funnel routes before issuing up or exposing our listener.
    try { await command(['serve', 'reset']) }
    catch (error) {
      if (!freshState) throw error
      // A never-joined node has no persisted routes and may have no netMap yet.
      log('[tsnet] Serve reset failed with no prior tailscaled state; proceeding to join')
    }
    const keyDir = await mkdtemp(join(stateDir, 'join-'))
    try {
      const keyFile = join(keyDir, 'authkey')
      await writeFile(keyFile, config.authKey, { mode: 0o600 })
      await command(['up', `--auth-key=file:${keyFile}`, `--hostname=${config.hostname}`, '--accept-dns=false', '--timeout=30s',
        ...(config.controlURL ? [`--login-server=${config.controlURL}`] : [])])
    } finally { await rm(keyDir, { recursive: true, force: true }) }
    void child.exited.then(() => {
      if (!stopping) { log('[tsnet] child tailscaled exited; terminating bridge'); void close().finally(() => process.exit(1)) }
    })
    return { local, socket, whois: makeWhoIs(local), close,
      serve: (port, localPort) => command(['serve', '--bg', `--https=${port}`, `http://127.0.0.1:${localPort}`]) }
  } catch (error) { await close(); throw error }
}

export async function startTsnet(config: TsnetConfig, mattermostURL: string, createMcp: () => Server) {
  const node = await startNode(config)
  let proxy: Awaited<ReturnType<typeof serviceProxy>> | undefined
  let listener: ReturnType<typeof mcpListener> | undefined
  const close = async () => { await listener?.close(); proxy?.close(); await node.close() }
  try {
    if (config.expectedDevice) proxy = await serviceProxy(mattermostURL, config.expectedDevice, node.local, node.whois,
      (ip, port) => dial(node.socket, ip, port))
    return { proxy: proxy?.url, close, async listen() {
      if (config.port) { listener = mcpListener(node.whois, config.allow, createMcp); await node.serve(config.port, listener.port!) }
    } }
  } catch (error) { await close(); throw error }
}
