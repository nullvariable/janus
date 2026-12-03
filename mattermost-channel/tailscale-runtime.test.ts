import { expect, test } from 'bun:test'
import { createServer } from 'node:net'
import { connect } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { dial, localAPI, mcpListener, serviceProxy } from './tailscale-runtime'
import { makeWhoIs } from './tailscale-auth'
const identity = { id: 'node-fixture', device: 'mm-device', tags: [] }

test('real Unix socket LocalAPI: WhoIs success, HTTP error, invalid JSON, dial upgrade', async () => {
  const dir = await mkdtemp(join(import.meta.dir, '.tsnet-test-'))
  const socket = join(dir, 'api.sock')
  const server = createServer(client => {
    let buffer = ''
    const receive = (data: Buffer) => {
      buffer += data.toString()
      if (!buffer.includes('\r\n\r\n')) return
      client.removeListener('data', receive)
      if (buffer.startsWith('POST /localapi/v0/dial')) {
        expect(buffer).toContain('Dial-Host: 100.64.0.10')
        expect(buffer).toContain('Dial-Port: 443')
        expect(buffer).toContain('Dial-Network: tcp')
        client.write('HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: ts-dial\r\n\r\n')
        client.on('data', data => client.write(data))
        client.on('end', () => client.end())
      } else {
        const status = buffer.includes('100.64.0.10') || buffer.includes('/bad-json') ? 200 : 404
        const body = buffer.includes('/bad-json') ? 'invalid' : JSON.stringify({ Node: { StableID: identity.id, Hostinfo: { Hostname: identity.device } } })
        client.end(`HTTP/1.1 ${status} Result\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`)
      }
    }
    client.on('data', receive)
  })
  await new Promise<void>(resolve => server.listen(socket, resolve))
  try {
    const api = localAPI(socket)
    expect((await makeWhoIs(api)('100.64.0.10')).device).toBe('mm-device')
    await expect(api('/missing')).rejects.toThrow('404')
    await expect(api('/bad-json')).rejects.toThrow()
    const stream = await dial(socket, '100.64.0.10', 443)
    const echoed = new Promise<string>(resolve => stream.once('data', data => resolve(data.toString())))
    stream.resume()
    stream.write('hello')
    expect(await echoed).toBe('hello')
    stream.destroy()
  } finally { server.close(); await rm(dir, { recursive: true, force: true }) }
})

test('MCP HTTP authenticates every request and binds sessions to device identity', async () => {
  let calls = 0, deviceID = 'node-one'
  const listener = mcpListener(async () => { calls++; return { ...identity, id: deviceID } }, ['*'], () => {
    const server = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} }, instructions: 'fixture instructions' })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
    return server
  }, () => {})
  const url = `http://127.0.0.1:${listener.port}/mcp`
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-forwarded-for': '100.64.0.10' }
  try {
    expect((await fetch(url)).status).toBe(403)
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } }) })
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('fixture instructions')
    const session = response.headers.get('mcp-session-id')!
    expect(session).toBeTruthy()
    const list = () => fetch(url, { method: 'POST', headers: { ...headers, 'mcp-session-id': session }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) })
    expect(await (await list()).text()).toContain('tools')
    deviceID = 'node-two'
    expect((await list()).status).toBe(404)
    expect(calls).toBe(3)
  } finally { await listener.close() }
})

test('outbound CONNECT refuses wrong authority or changed device before dial', async () => {
  let current = identity, dials = 0
  const proxy = await serviceProxy('https://mm-device', 'mm-device', async () => ({ Peer: { fixture: { DNSName: 'mm-device.example.invalid.', TailscaleIPs: ['100.64.0.10'] } } }), async () => current,
    async () => { dials++; throw new Error('must not dial') }, () => {})
  async function tunnel(authority: string) {
    const socket = connect(Number(new URL(proxy.url).port), '127.0.0.1')
    try {
      const result = new Promise<string>(resolve => socket.once('data', data => resolve(data.toString())))
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
      return await result
    } finally { socket.destroy() }
  }
  try {
    expect(await tunnel('other:443')).toContain('403')
    current = { ...identity, id: 'replacement' }
    expect(await tunnel('mm-device:443')).toContain('403')
    expect(dials).toBe(0)
  } finally { proxy.close() }
})

test('verified proxy carries HTTPS and WSS while preserving TLS hostname checks', async () => {
  const dir = await mkdtemp(join(import.meta.dir, '.tsnet-test-'))
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem')
  const openssl = Bun.spawn(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', '/CN=mm-device', '-addext', 'subjectAltName=DNS:mm-device'], { stdout: 'ignore', stderr: 'ignore' })
  expect(await openssl.exited).toBe(0)
  const tls = { key: await Bun.file(key).text(), cert: await Bun.file(cert).text() }
  const backend = Bun.serve({ hostname: '127.0.0.1', port: 0, tls,
    fetch(req, server) { if (server.upgrade(req)) return; return new Response('verified HTTPS') },
    websocket: { message(ws, message) { ws.send(message) } },
  })
  let checks = 0
  const proxy = await serviceProxy('https://mm-device', 'mm-device', async () => ({ Peer: { fixture: { DNSName: 'mm-device.example.invalid.', TailscaleIPs: ['100.64.0.10'] } } }), async () => { checks++; return identity },
    async (ip, port) => {
      expect(ip).toBe('100.64.0.10'); expect(port).toBe(443)
      return connect(backend.port!, '127.0.0.1')
    }, () => {})
  try {
    const response = await fetch('https://mm-device/', { proxy: proxy.url, tls: { ca: tls.cert } })
    expect(await response.text()).toBe('verified HTTPS')
    const ws = new WebSocket('wss://mm-device/ws', { proxy: proxy.url, tls: { ca: tls.cert } })
    const echo = new Promise<string>((resolve, reject) => {
      ws.onopen = () => ws.send('verified WSS')
      ws.onmessage = event => resolve(String(event.data))
      ws.onerror = () => reject(new Error('WSS failed'))
    })
    expect(await echo).toBe('verified WSS')
    ws.close()
    expect(checks).toBeGreaterThanOrEqual(5)
  } finally { proxy.close(); backend.stop(true); await rm(dir, { recursive: true, force: true }) }
}, 10000)

test('child lifecycle uses isolated flags, secret file, startup failure cleanup and exclusive state', async () => {
  const { startNode } = await import('./tailscale-runtime')
  const { chmod, mkdir, readdir } = await import('node:fs/promises')
  const dir = await mkdtemp(join(import.meta.dir, '.tsnet-test-'))
  const bin = join(dir, 'bin'), stateDir = join(dir, 'state')
  await mkdir(bin)
  // Fake executables exercise real spawn/cleanup without joining any network.
  await Bun.write(join(bin, 'tailscaled'), `#!${process.execPath}\nconst args = process.argv.slice(2);\nconst socket = args.find(x => x.startsWith('--socket=')).slice(9);\nawait Bun.write(${JSON.stringify(join(dir, 'daemon-args.json'))}, JSON.stringify(args));\nconst server = Bun.serve({unix: socket, fetch() { return Response.json({BackendState:'Running'}) }});\nprocess.on('SIGTERM', () => {server.stop(true); process.exit(0)});\n`)
  await Bun.write(join(bin, 'tailscale'), `#!${process.execPath}\nconst args = process.argv.slice(2);\nif (args.includes('up')) {\n const file = args.find(x => x.startsWith('--auth-key=file:')).slice(16);\n if ((await Bun.file(file).text()) !== 'tskey-auth-PLACEHOLDER') process.exit(2);\n}\nif (await Bun.file(${JSON.stringify(join(dir, 'fail'))}).exists()) process.exit(1);\n`)
  await chmod(join(bin, 'tailscaled'), 0o700); await chmod(join(bin, 'tailscale'), 0o700)
  const previousPath = process.env.PATH
  process.env.PATH = bin + ':' + previousPath
  const config = { authKey: 'tskey-auth-PLACEHOLDER', allow: ['*'], hostname: 'fixture-bridge', stateDir }
  try {
    const node = await startNode(config)
    try {
      await expect(startNode(config)).rejects.toThrow()
      await node.serve(8443, 12345)
      const args = await Bun.file(join(dir, 'daemon-args.json')).json()
      expect(args).toContain('--tun=userspace-networking')
      expect(args).toContain(`--state=${join(stateDir, 'tailscaled.state')}`)
      expect(JSON.stringify(args)).not.toContain('tskey-')
      expect((await readdir(stateDir)).some(x => x.startsWith('join-'))).toBe(false)
    } finally { await node.close() }
    expect(await Bun.file(join(stateDir, 'owner.lock')).exists()).toBe(false)
    await Bun.write(join(dir, 'fail'), '1')
    await expect(startNode(config)).rejects.toThrow('command failed')
    expect((await readdir(stateDir)).includes('owner.lock')).toBe(false)
    expect((await readdir(stateDir)).some(x => x.startsWith('join-'))).toBe(false)
  } finally { process.env.PATH = previousPath; await rm(dir, { recursive: true, force: true }) }
}, 10000)

test('fresh state tolerates reset failure before up; persisted state makes reset failure fatal', async () => {
  const { startNode } = await import('./tailscale-runtime')
  const { chmod, mkdir, readdir } = await import('node:fs/promises')
  const dir = await mkdtemp(join(import.meta.dir, '.tsnet-test-'))
  const bin = join(dir, 'bin'), stateDir = join(dir, 'state'), commands = join(dir, 'commands.json')
  await mkdir(bin)
  await Bun.write(commands, '[]')
  await Bun.write(join(bin, 'tailscaled'), `#!${process.execPath}
const args = process.argv.slice(2);
const socket = args.find(x => x.startsWith('--socket=')).slice(9);
const state = args.find(x => x.startsWith('--state=')).slice(8);
const joined = await Bun.file(state).exists();
// The daemon can create state before LocalAPI becomes ready, even before joining.
if (!joined) await Bun.write(state, '{}');
const server = Bun.serve({unix: socket, fetch() { return Response.json({BackendState: joined ? 'Running' : 'NeedsLogin'}) }});
process.on('SIGTERM', () => {server.stop(true); process.exit(0)});
`)
  await Bun.write(join(bin, 'tailscale'), `#!${process.execPath}
const args = process.argv.slice(2);
const command = args[1];
const commands = ${JSON.stringify(commands)};
await Bun.write(commands, JSON.stringify([...(await Bun.file(commands).json()), command]));
if (command === 'serve') { console.error('netMap is nil'); process.exit(1); }
if (command === 'up') await Bun.write(${JSON.stringify(join(stateDir, 'tailscaled.state'))}, JSON.stringify({joined: true}));
`)
  await chmod(join(bin, 'tailscaled'), 0o700); await chmod(join(bin, 'tailscale'), 0o700)
  const previousPath = process.env.PATH
  process.env.PATH = bin + ':' + previousPath
  const config = { authKey: 'tskey-auth-PLACEHOLDER', allow: ['*'], hostname: 'fixture-bridge', stateDir }
  try {
    const node = await startNode(config)
    try {
      expect(await Bun.file(commands).json()).toEqual(['serve', 'up'])
      expect(await Bun.file(join(stateDir, 'tailscaled.state')).json()).toEqual({ joined: true })
      // The fresh-state exception must never apply to enabling Serve itself.
      await expect(node.serve(8443, 12345)).rejects.toThrow('command failed')
    } finally { await node.close() }
    await Bun.write(commands, '[]')
    await expect(startNode(config)).rejects.toThrow('command failed')
    expect(await Bun.file(commands).json()).toEqual(['serve'])
    const files = await readdir(stateDir)
    expect(files).not.toContain('owner.lock')
    expect(files.some(x => x.startsWith('join-'))).toBe(false)
  } finally { process.env.PATH = previousPath; await rm(dir, { recursive: true, force: true }) }
}, 10000)

test('service startup rejects HTTP and identity mismatch before creating a proxy', async () => {
  const local = async () => ({ Peer: { fixture: { DNSName: 'mm-device.example.invalid.', TailscaleIPs: ['100.64.0.10'] } } })
  const neverDial = async () => { throw new Error('must not dial') }
  await expect(serviceProxy('http://mm-device', 'mm-device', local, async () => identity, neverDial, () => {})).rejects.toThrow('HTTPS')
  await expect(serviceProxy('https://mm-device', 'wrong-device', local, async () => identity, neverDial, () => {})).rejects.toThrow('verification failed')
})

test('LocalAPI dial refuses direct-network fallback and malformed destinations', async () => {
  const dir = await mkdtemp(join(import.meta.dir, '.tsnet-test-'))
  const socket = join(dir, 'api.sock')
  const server = createServer(client => client.once('data', () => client.end('HTTP/1.1 200 OK\r\nDial-Self: true\r\nContent-Length: 0\r\n\r\n')))
  await new Promise<void>(resolve => server.listen(socket, resolve))
  try {
    await expect(dial(socket, '100.64.0.10', 443)).rejects.toThrow()
    await expect(dial(socket, 'host\r\nInjected: value', 443)).rejects.toThrow()
  } finally { server.close(); await rm(dir, { recursive: true, force: true }) }
})
