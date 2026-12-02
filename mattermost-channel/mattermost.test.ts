import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MattermostClient, type MattermostPost, type PostedEvent } from './mattermost'

const CHANNEL = 'chan1'
const BOT_ID = 'bot-user'

function mkPost(id: string, createAt: number, userId = 'user-id', message = `msg ${id}`): MattermostPost {
  return { id, channel_id: CHANNEL, user_id: userId, message, create_at: createAt, root_id: '' }
}

interface MockMM {
  url: string
  state: { wsConnections: number; pings: number; posts: MattermostPost[] }
  sendPosted: (post: MattermostPost) => void
  stop: () => void
}

// Minimal Mattermost stand-in: REST endpoints the client touches plus the
// websocket. `respondToPings: false` simulates a half-dead connection — the
// socket stays open but the server never answers ping actions.
function makeMockMM(opts: { respondToPings?: boolean } = {}): MockMM {
  const state = { wsConnections: 0, pings: 0, posts: [] as MattermostPost[] }
  const sockets = new Set<Bun.ServerWebSocket<unknown>>()
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url)
      if (url.pathname === '/api/v4/websocket') {
        return srv.upgrade(req) ? undefined : new Response('no upgrade', { status: 400 })
      }
      if (url.pathname === '/api/v4/users/me') return Response.json({ id: BOT_ID })
      if (/^\/api\/v4\/channels\/[^/]+\/posts$/.test(url.pathname)) {
        // Real API returns newest-first order
        const sorted = [...state.posts].sort((a, b) => b.create_at - a.create_at)
        return Response.json({
          order: sorted.map((p) => p.id),
          posts: Object.fromEntries(sorted.map((p) => [p.id, p])),
        })
      }
      if (url.pathname === '/api/v4/users/ids') {
        return Response.json([{ id: 'user-id', username: 'alice' }])
      }
      return new Response('not found', { status: 404 })
    },
    websocket: {
      open(ws) {
        state.wsConnections++
        sockets.add(ws)
      },
      message(ws, msg) {
        const data = JSON.parse(String(msg))
        if (data.action === 'ping') {
          state.pings++
          if (opts.respondToPings !== false) {
            ws.send(JSON.stringify({ status: 'OK', seq_reply: data.seq }))
          }
        }
      },
      close(ws) {
        sockets.delete(ws)
      },
    },
  })
  return {
    url: `http://localhost:${server.port}`,
    state,
    sendPosted(post) {
      const frame = JSON.stringify({
        event: 'posted',
        broadcast: { channel_id: post.channel_id },
        data: { post: JSON.stringify(post), sender_name: 'alice' },
      })
      for (const ws of sockets) ws.send(frame)
    },
    stop: () => server.stop(true),
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function tmpStateFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'mm-test-')), 'last-seen.json')
}

test('sends ping actions on the configured interval', async () => {
  const mm = makeMockMM()
  const client = new MattermostClient({
    url: mm.url,
    token: 't',
    channelId: CHANNEL,
    onPosted: () => {},
    pingIntervalMs: 40,
    reconnectDelayMs: 20,
  })
  await client.connect()
  await sleep(180)
  client.disconnect()
  mm.stop()
  expect(mm.state.pings).toBeGreaterThanOrEqual(2)
})

test('reconnects when pings go unanswered on a half-dead connection', async () => {
  const mm = makeMockMM({ respondToPings: false })
  const client = new MattermostClient({
    url: mm.url,
    token: 't',
    channelId: CHANNEL,
    onPosted: () => {},
    pingIntervalMs: 40,
    reconnectDelayMs: 20,
  })
  await client.connect()
  // tick1 sends a ping, tick2 sees no reply and forces a reconnect
  await sleep(400)
  client.disconnect()
  mm.stop()
  expect(mm.state.wsConnections).toBeGreaterThanOrEqual(2)
})

test('backfills posts missed while disconnected, oldest first', async () => {
  const mm = makeMockMM()
  mm.state.posts = [mkPost('p0', 100), mkPost('p1', 200), mkPost('p2', 300)]
  const stateFile = tmpStateFile()
  writeFileSync(stateFile, JSON.stringify({ create_at: 100, post_id: 'p0' }))

  const delivered: PostedEvent[] = []
  const client = new MattermostClient({
    url: mm.url,
    token: 't',
    channelId: CHANNEL,
    onPosted: (e) => delivered.push(e),
    stateFile,
  })
  await client.connect()
  await sleep(200)
  client.disconnect()
  mm.stop()

  expect(delivered.map((e) => e.post.id)).toEqual(['p1', 'p2'])
  // sender resolved for backfilled posts
  expect(delivered[0].sender_name).toBe('alice')
  // state file advanced to the newest delivered post
  expect(JSON.parse(readFileSync(stateFile, 'utf8')).post_id).toBe('p2')
})

test('first connect with no state file records position without replaying history', async () => {
  const mm = makeMockMM()
  mm.state.posts = [mkPost('p0', 100), mkPost('p1', 200)]
  const stateFile = tmpStateFile()

  const delivered: PostedEvent[] = []
  const client = new MattermostClient({
    url: mm.url,
    token: 't',
    channelId: CHANNEL,
    onPosted: (e) => delivered.push(e),
    stateFile,
  })
  await client.connect()
  await sleep(200)
  client.disconnect()
  mm.stop()

  expect(delivered).toEqual([])
  expect(existsSync(stateFile)).toBe(true)
  expect(JSON.parse(readFileSync(stateFile, 'utf8')).post_id).toBe('p1')
})

test('backfill skips the bot\'s own posts', async () => {
  const mm = makeMockMM()
  mm.state.posts = [mkPost('p0', 100), mkPost('own', 200, BOT_ID), mkPost('p1', 300)]
  const stateFile = tmpStateFile()
  writeFileSync(stateFile, JSON.stringify({ create_at: 100, post_id: 'p0' }))

  const delivered: PostedEvent[] = []
  const client = new MattermostClient({
    url: mm.url,
    token: 't',
    channelId: CHANNEL,
    onPosted: (e) => delivered.push(e),
    stateFile,
  })
  await client.connect()
  await sleep(200)
  client.disconnect()
  mm.stop()

  expect(delivered.map((e) => e.post.id)).toEqual(['p1'])
})

test('a post arriving both live and via backfill is delivered once', async () => {
  const mm = makeMockMM()
  const p1 = mkPost('p1', 200)
  mm.state.posts = [mkPost('p0', 100), p1]
  const stateFile = tmpStateFile()
  writeFileSync(stateFile, JSON.stringify({ create_at: 100, post_id: 'p0' }))

  const delivered: PostedEvent[] = []
  const client = new MattermostClient({
    url: mm.url,
    token: 't',
    channelId: CHANNEL,
    onPosted: (e) => delivered.push(e),
    stateFile,
  })
  await client.connect()
  // live event races the in-flight backfill fetch
  mm.sendPosted(p1)
  await sleep(250)
  client.disconnect()
  mm.stop()

  expect(delivered.map((e) => e.post.id)).toEqual(['p1'])
})

test('live posts advance the persisted last-seen position', async () => {
  const mm = makeMockMM()
  const stateFile = tmpStateFile()
  writeFileSync(stateFile, JSON.stringify({ create_at: 100, post_id: 'p0' }))

  const delivered: PostedEvent[] = []
  const client = new MattermostClient({
    url: mm.url,
    token: 't',
    channelId: CHANNEL,
    onPosted: (e) => delivered.push(e),
    stateFile,
  })
  await client.connect()
  await sleep(50)
  mm.sendPosted(mkPost('p9', 900))
  await sleep(150)
  client.disconnect()
  mm.stop()

  expect(delivered.map((e) => e.post.id)).toEqual(['p9'])
  expect(JSON.parse(readFileSync(stateFile, 'utf8')).post_id).toBe('p9')
})