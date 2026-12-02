/**
 * Mattermost WebSocket + REST client for the channel plugin.
 * Connects via WS to receive real-time posted events, and exposes
 * a REST method to post messages back.
 */

import { writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { captureApiError, captureException } from './sentry.js'

export interface MattermostFileInfo {
  id: string
  name: string
  extension: string
  mime_type: string
}

export interface MattermostPost {
  id: string
  channel_id: string
  user_id: string
  message: string
  create_at: number
  root_id: string
  // Empty for regular chat; `system_*` for Mattermost-generated posts
  // (join/leave channel, member added/removed, header changed, …).
  type?: string
  // Present when the post carries attachments. `metadata.files` is included in
  // the websocket post payload; `file_ids` is the id-only fallback.
  file_ids?: string[]
  metadata?: { files?: MattermostFileInfo[] }
}

export interface PostedEvent {
  post: MattermostPost
  sender_name: string
}

export type OnPosted = (event: PostedEvent) => void

interface MattermostClientOpts {
  url: string
  token: string
  channelId: string
  onPosted: OnPosted
  onConnected?: () => void
  onDisconnected?: () => void
  // Application-level keepalive: send a Mattermost `ping` action every
  // intervalMs; if the previous ping got no frame back by the next tick the
  // connection is half-dead (e.g. the server was bounced and TCP never saw a
  // reset) and we force a reconnect. 0 disables.
  pingIntervalMs?: number
  // Initial reconnect backoff (doubles up to maxReconnectDelay).
  reconnectDelayMs?: number
  // Path for last-seen post persistence. When set, every delivered post's
  // position is recorded here and on (re)connect any posts newer than the
  // recorded position are fetched and delivered — so posts made while the
  // connection was down are not lost.
  stateFile?: string
  // Optional verified tailnet CONNECT proxy (Bun >= 1.3.6).
  proxy?: string
}

interface LastSeen {
  create_at: number
  post_id: string
}

export class MattermostClient {
  private proxy?: string
  private url: string
  private token: string
  private channelId: string
  private onPosted: OnPosted
  private onConnected?: () => void
  private onDisconnected?: () => void

  private ws: WebSocket | null = null
  private wsSeq = 1
  private botUserId: string | null = null
  private reconnectDelay: number
  private initialReconnectDelay: number
  private maxReconnectDelay = 30000
  private shouldReconnect = true

  private pingIntervalMs: number
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private awaitingPong = false

  private stateFile?: string
  private backfilling = false
  private pendingLive: PostedEvent[] = []
  private deliveredIds = new Set<string>()
  private static readonly DELIVERED_MAX = 500

  constructor(opts: MattermostClientOpts) {
    this.proxy = opts.proxy
    this.url = opts.url.replace(/\/+$/, '')
    this.token = opts.token
    this.channelId = opts.channelId
    this.onPosted = opts.onPosted
    this.onConnected = opts.onConnected
    this.onDisconnected = opts.onDisconnected
    this.pingIntervalMs = opts.pingIntervalMs ?? 30_000
    this.initialReconnectDelay = opts.reconnectDelayMs ?? 1000
    this.reconnectDelay = this.initialReconnectDelay
    this.stateFile = opts.stateFile
  }

  private fetch(url: string, options?: RequestInit): Promise<Response> {
    return this.proxy
      ? fetch(url, { ...options, proxy: this.proxy, redirect: 'error' })
      : fetch(url, options)
  }

  /** Fetch the bot's own user ID to filter echo messages. */
  async fetchBotUserId(): Promise<string> {
    const url = `${this.url}/api/v4/users/me`
    const res = await this.fetch(url, {
      headers: { Authorization: `Bearer ${this.token}` },
    })
    if (!res.ok) {
      const body = await res.text()
      void captureApiError(url, res.status, body, { endpoint: 'users/me' })
      throw new Error(`Failed to fetch bot user: ${res.status} ${body}`)
    }
    const user = (await res.json()) as { id: string }
    this.botUserId = user.id
    return user.id
  }

  /** Start the WebSocket connection. Call fetchBotUserId() first. */
  async connect(): Promise<void> {
    if (!this.botUserId) {
      await this.fetchBotUserId()
    }
    this.shouldReconnect = true
    this.openWebSocket()
  }

  /** Gracefully close the connection without reconnecting. */
  disconnect(): void {
    this.shouldReconnect = false
    this.stopPing()
    if (this.ws) {
      this.ws.close()
      this.ws = null
    }
  }

  /** Post a message to a Mattermost channel. */
  async postMessage(channelId: string, message: string): Promise<void> {
    const url = `${this.url}/api/v4/posts`
    const res = await this.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ channel_id: channelId, message }),
    })
    if (!res.ok) {
      const text = await res.text()
      void captureApiError(url, res.status, text, { endpoint: 'posts', channel_id: channelId })
      throw new Error(`Failed to post message: ${res.status} ${text}`)
    }
  }

  /** Add an emoji reaction to a post. */
  async addReaction(postId: string, emojiName: string): Promise<void> {
    if (!this.botUserId) await this.fetchBotUserId()
    const url = `${this.url}/api/v4/reactions`
    const res = await this.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        user_id: this.botUserId,
        post_id: postId,
        emoji_name: emojiName.replace(/^:|:$/g, ''),
      }),
    })
    if (!res.ok) {
      const text = await res.text()
      void captureApiError(url, res.status, text, { endpoint: 'reactions', post_id: postId })
      throw new Error(`Failed to add reaction: ${res.status} ${text}`)
    }
  }

  /** Fetch metadata (name, extension, mime_type) for a file attachment. */
  async getFileInfo(fileId: string): Promise<MattermostFileInfo> {
    const url = `${this.url}/api/v4/files/${fileId}/info`
    const res = await this.fetch(url, {
      headers: { Authorization: `Bearer ${this.token}` },
    })
    if (!res.ok) {
      const body = await res.text()
      void captureApiError(url, res.status, body, { endpoint: 'files/info', file_id: fileId })
      throw new Error(`Failed to fetch file info: ${res.status} ${body}`)
    }
    return (await res.json()) as MattermostFileInfo
  }

  /** Download a file attachment's bytes to a local path. Returns bytes written. */
  async downloadFile(fileId: string, destPath: string): Promise<number> {
    const url = `${this.url}/api/v4/files/${fileId}`
    const res = await this.fetch(url, {
      headers: { Authorization: `Bearer ${this.token}` },
    })
    if (!res.ok) {
      const body = await res.text()
      void captureApiError(url, res.status, body, { endpoint: 'files', file_id: fileId })
      throw new Error(`Failed to download file: ${res.status} ${body}`)
    }
    const bytes = Buffer.from(await res.arrayBuffer())
    writeFileSync(destPath, bytes)
    return bytes.length
  }

  /** Fetch the most recent posts in a channel (newest-first from the API). */
  async getChannelPosts(channelId: string, perPage = 50): Promise<MattermostPost[]> {
    const n = Math.min(Math.max(Math.floor(perPage) || 50, 1), 200)
    const url = `${this.url}/api/v4/channels/${channelId}/posts?per_page=${n}`
    const res = await this.fetch(url, { headers: { Authorization: `Bearer ${this.token}` } })
    if (!res.ok) {
      const body = await res.text()
      void captureApiError(url, res.status, body, { endpoint: 'channels/posts', channel_id: channelId })
      throw new Error(`Failed to fetch posts: ${res.status} ${body}`)
    }
    const data = (await res.json()) as { order: string[]; posts: Record<string, MattermostPost> }
    return (data.order ?? []).map((id) => data.posts[id]).filter(Boolean)
  }

  private teamIdCache: string | null = null
  /** Resolve (and cache) the team a channel belongs to (needed for search). */
  async getTeamId(channelId: string): Promise<string> {
    if (this.teamIdCache) return this.teamIdCache
    const url = `${this.url}/api/v4/channels/${channelId}`
    const res = await this.fetch(url, { headers: { Authorization: `Bearer ${this.token}` } })
    if (!res.ok) {
      const body = await res.text()
      void captureApiError(url, res.status, body, { endpoint: 'channels', channel_id: channelId })
      throw new Error(`Failed to fetch channel: ${res.status} ${body}`)
    }
    const ch = (await res.json()) as { team_id: string }
    this.teamIdCache = ch.team_id
    return ch.team_id
  }

  /** Full-text search posts in the channel's team, filtered to that channel. */
  async searchChannelPosts(channelId: string, terms: string): Promise<MattermostPost[]> {
    const teamId = await this.getTeamId(channelId)
    const url = `${this.url}/api/v4/teams/${teamId}/posts/search`
    const res = await this.fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ terms, is_or_search: false }),
    })
    if (!res.ok) {
      const body = await res.text()
      void captureApiError(url, res.status, body, { endpoint: 'posts/search', channel_id: channelId })
      throw new Error(`Failed to search posts: ${res.status} ${body}`)
    }
    const data = (await res.json()) as { order: string[]; posts: Record<string, MattermostPost> }
    return (data.order ?? []).map((id) => data.posts[id]).filter((p) => p && p.channel_id === channelId)
  }

  /** Resolve user_ids to usernames (best-effort; unknown ids omitted). */
  async resolveUsernames(userIds: string[]): Promise<Record<string, string>> {
    const ids = [...new Set(userIds.filter(Boolean))]
    if (ids.length === 0) return {}
    try {
      const res = await this.fetch(`${this.url}/api/v4/users/ids`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(ids),
      })
      if (!res.ok) return {}
      const users = (await res.json()) as Array<{ id: string; username: string }>
      return Object.fromEntries(users.map((u) => [u.id, u.username]))
    } catch {
      return {}
    }
  }

  /** Send a typing indicator to a channel. */
  async sendTyping(channelId: string): Promise<void> {
    if (!this.botUserId) return
    try {
      await this.fetch(`${this.url}/api/v4/users/${this.botUserId}/typing`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ channel_id: channelId }),
      })
    } catch {
      // typing indicator is best-effort
    }
  }

  private openWebSocket(): void {
    const wsUrl = this.url.replace(/^http/, 'ws') + '/api/v4/websocket'
    const ws = this.proxy ? new WebSocket(wsUrl, { proxy: this.proxy }) : new WebSocket(wsUrl)
    this.ws = ws

    // Runs exactly once per socket whether the loss came from a real close
    // event or from the keepalive declaring the connection half-dead.
    let lost = false
    const onLoss = () => {
      if (lost) return
      lost = true
      this.stopPing()
      if (this.ws === ws) this.ws = null
      this.onDisconnected?.()
      if (this.shouldReconnect) {
        setTimeout(() => this.openWebSocket(), this.reconnectDelay)
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelay)
      }
    }

    ws.onopen = () => {
      // Authenticate
      ws.send(JSON.stringify({
        seq: this.wsSeq++,
        action: 'authentication_challenge',
        data: { token: this.token },
      }))
      this.reconnectDelay = this.initialReconnectDelay // reset on successful connect
      this.startPing(ws, onLoss)
      this.onConnected?.()
      void this.backfill()
    }

    ws.onmessage = (event) => {
      // Any frame proves the connection is alive.
      this.awaitingPong = false
      try {
        const data = JSON.parse(String(event.data))
        this.handleEvent(data)
      } catch {
        // ignore unparseable frames
      }
    }

    ws.onclose = () => onLoss()

    ws.onerror = (event) => {
      // onclose fires after onerror, so reconnect is handled there.
      // Report the error to GlitchTip so persistent WS issues are visible.
      const err = (event as ErrorEvent)?.error ?? new Error(`WebSocket error on ${wsUrl}`)
      captureException(err, { ws_url: wsUrl })
    }
  }

  // -------------------------------------------------------------------------
  // Keepalive
  // -------------------------------------------------------------------------

  private startPing(ws: WebSocket, onLoss: () => void): void {
    this.stopPing()
    if (this.pingIntervalMs <= 0) return
    this.pingTimer = setInterval(() => {
      if (this.awaitingPong) {
        // Nothing came back since the last ping — the socket is half-dead
        // (server bounce with no TCP reset). Tear it down and reconnect.
        console.error('[mattermost-channel] ping unanswered; forcing reconnect')
        this.stopPing()
        ws.onopen = null
        ws.onmessage = null
        ws.onclose = null
        ws.onerror = null
        try { ws.close() } catch { /* already dead */ }
        onLoss()
        return
      }
      this.awaitingPong = true
      try {
        ws.send(JSON.stringify({ seq: this.wsSeq++, action: 'ping' }))
      } catch {
        // send failure surfaces as an unanswered ping on the next tick
      }
    }, this.pingIntervalMs)
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    this.awaitingPong = false
  }

  // -------------------------------------------------------------------------
  // Delivery + last-seen persistence + backfill
  // -------------------------------------------------------------------------

  private loadLastSeen(): LastSeen | null {
    if (!this.stateFile) return null
    try {
      const d = JSON.parse(readFileSync(this.stateFile, 'utf8'))
      if (typeof d?.create_at === 'number' && typeof d?.post_id === 'string') return d
    } catch {
      // missing or corrupt — treat as no recorded position
    }
    return null
  }

  private saveLastSeen(post: MattermostPost): void {
    if (!this.stateFile) return
    const cur = this.loadLastSeen()
    if (cur && cur.create_at >= post.create_at) return // never move backwards
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true })
      writeFileSync(this.stateFile, JSON.stringify({ create_at: post.create_at, post_id: post.id }))
    } catch (err) {
      console.error(`[mattermost-channel] failed to save last-seen state: ${err instanceof Error ? err.message : err}`)
    }
  }

  /** Single funnel for live + backfilled posts: echo filter, de-dup, position. */
  private deliver(post: MattermostPost, sender_name: string): void {
    if (post.user_id === this.botUserId) return
    if (this.deliveredIds.has(post.id)) return
    this.deliveredIds.add(post.id)
    if (this.deliveredIds.size > MattermostClient.DELIVERED_MAX) {
      const first = this.deliveredIds.values().next().value
      if (first !== undefined) this.deliveredIds.delete(first)
    }
    this.saveLastSeen(post)
    this.onPosted({ post, sender_name })
  }

  /**
   * Fetch posts made while we weren't connected and deliver them oldest-first.
   * Runs on every (re)connect. First-ever run (no state file) records the
   * channel's current position without replaying history.
   */
  private async backfill(): Promise<void> {
    if (!this.stateFile || this.backfilling) return
    this.backfilling = true
    try {
      const last = this.loadLastSeen()
      const posts = await this.getChannelPosts(this.channelId, 50) // newest-first
      if (!last) {
        const newest = posts[0]
        if (newest) this.saveLastSeen(newest)
        return
      }
      const missed = posts
        .filter((p) => p.create_at > last.create_at && p.id !== last.post_id)
        .filter((p) => p.user_id !== this.botUserId)
        .sort((a, b) => a.create_at - b.create_at)
      if (missed.length === 0) return
      console.error(`[mattermost-channel] backfilling ${missed.length} post(s) missed while disconnected`)
      const names = await this.resolveUsernames(missed.map((p) => p.user_id))
      for (const p of missed) this.deliver(p, names[p.user_id] ?? '')
    } catch (err) {
      console.error(`[mattermost-channel] backfill failed: ${err instanceof Error ? err.message : err}`)
      captureException(err, { phase: 'backfill' })
    } finally {
      this.backfilling = false
      // Live posts that arrived mid-backfill were held back to preserve
      // ordering; flush them now (deliver() de-dups any overlap).
      for (const ev of this.pendingLive.splice(0)) this.deliver(ev.post, ev.sender_name)
    }
  }

  private handleEvent(data: any): void {
    if (data.event !== 'posted') return

    const channelId = data.broadcast?.channel_id
    if (channelId !== this.channelId) return

    let post: MattermostPost
    try {
      post = JSON.parse(data.data.post)
    } catch {
      return
    }

    const ev: PostedEvent = { post, sender_name: data.data.sender_name ?? '' }
    if (this.backfilling) {
      this.pendingLive.push(ev)
      return
    }
    this.deliver(ev.post, ev.sender_name)
  }
}
