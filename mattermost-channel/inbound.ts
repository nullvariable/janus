/**
 * Classify an inbound Mattermost message for the tmux-inject (Hermes) path.
 *
 * Messages beginning with `!` are treated as *direct commands* to the TUI,
 * bypassing the `<channel ...>` wrapper AND the `/queue ` prefix so they land
 * immediately and can interrupt a running turn:
 *
 *   "!<command>"  -> run <command> now  (e.g. "!/clear", "! /compact")
 *   "!"           -> graceful stop      (send Escape to the pane)
 *
 * Everything else is normal chat: wrapped + queued as before.
 *
 * Pure function (no side effects) so it can be unit-tested without the
 * websocket / tmux machinery.
 */
export type InboundKind =
  | { mode: 'chat' }
  | { mode: 'command'; cmd: string }
  | { mode: 'stop' }

export function classifyInbound(message: string): InboundKind {
  const trimmed = String(message ?? '').trim()
  if (!trimmed.startsWith('!')) return { mode: 'chat' }
  // Strip the leading '!' and any whitespace immediately after it, so both
  // "!/clear" and "! /clear" yield "/clear".
  const cmd = trimmed.slice(1).replace(/^\s+/, '')
  return cmd === '' ? { mode: 'stop' } : { mode: 'command', cmd }
}

/**
 * Mattermost delivers system posts (user joined/left channel, member added/
 * removed, header changed, …) as ordinary `posted` websocket events with a
 * `type` starting with `system_`. By default these are noise — an agent
 * shouldn't wake up because someone joined the channel — so they're dropped
 * unless a stack opts in via MATTERMOST_ALLOW_SYSTEM_EVENTS:
 *
 *   (unset/empty)                              -> all system_* posts dropped
 *   "all"                                      -> every system post forwarded
 *   "system_join_channel,system_leave_channel" -> only those types forwarded
 */
export type SystemEventAllowlist = 'all' | Set<string>

export function parseSystemEventAllowlist(spec?: string): SystemEventAllowlist {
  const s = (spec ?? '').trim().toLowerCase()
  if (s === 'all') return 'all'
  return new Set(s.split(',').map((t) => t.trim()).filter(Boolean))
}

/** Should this post be dropped as an unwanted system event? */
export function isSuppressedSystemPost(
  postType: string | undefined,
  allow: SystemEventAllowlist,
): boolean {
  const type = (postType ?? '').trim().toLowerCase()
  if (!type.startsWith('system_')) return false // regular chat, never suppressed
  if (allow === 'all') return false
  return !allow.has(type)
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'])

/**
 * Is this Mattermost attachment an image we can hand to the vision helper?
 * Matches on mime type first (image/*), then on file extension as a fallback.
 */
export function isImageAttachment(info: { mime_type?: string; extension?: string }): boolean {
  const mime = (info.mime_type ?? '').toLowerCase()
  if (mime.startsWith('image/')) return true
  const ext = (info.extension ?? '').toLowerCase().replace(/^\./, '')
  return IMAGE_EXTS.has(ext)
}

function appendRefs(message: string, paths: string[], tag: 'image' | 'file'): string {
  const clean = paths.filter((p) => p && p.trim())
  if (clean.length === 0) return message
  const refs = clean.map((p) => `[${tag}: ${p}]`).join(' ')
  const body = String(message ?? '').trim()
  return body ? `${body} ${refs}` : refs
}

/**
 * Append downloaded image paths so Hermes's `extract_image_refs` detects them
 * (it scans free-form text for on-disk image paths) and the vision helper
 * analyzes them. Kept on the same visual line so the single-line inject wrapper
 * stays intact.
 */
export function appendImageRefs(message: string, paths: string[]): string {
  return appendRefs(message, paths, 'image')
}

/**
 * Append downloaded non-image file paths so the agent sees them and can open them
 * with her own tools (read_file, transcription, shell, etc.). These are NOT
 * auto-attached like images — they're just made available on disk.
 */
export function appendFileRefs(message: string, paths: string[]): string {
  return appendRefs(message, paths, 'file')
}

/**
 * Compose the inbound message body plus downloaded-attachment refs. Shared by
 * both delivery paths (tmux inject and the Claude Code channel notification)
 * so an image-only post never arrives as empty content.
 */
export function composeInboundContent(
  message: string,
  atts: { images: string[]; files: string[] },
): string {
  return appendFileRefs(appendImageRefs(message, atts.images), atts.files)
}

/**
 * Prepend a standing handler instruction to the inbound body. See the
 * MATTERMOST_INBOUND_PREFIX block in server.ts for the why.
 *
 * An empty or whitespace-only prefix is a no-op that returns the message
 * byte-for-byte, so agents that don't set the var behave exactly as before.
 *
 * The separator is a blank line on the notification path (Claude Code renders
 * multi-line content fine) and collapses to a single space on the tmux-inject
 * path, where the payload must stay one visual line or the trailing Enter
 * submits mid-message.
 */
export function applyInboundPrefix(
  message: string,
  prefix: string | undefined,
  opts: { singleLine?: boolean } = {},
): string {
  const p = String(prefix ?? '').trim()
  if (!p) return message
  return `${p}${opts.singleLine ? ' ' : '\n\n'}${message}`
}

/**
 * Format channel posts (the Mattermost API returns them newest-first) into a
 * readable oldest→newest transcript for the agent. `usernames` maps user_id to
 * a display name; unknown ids fall back to a short id.
 */
export function formatChannelPosts(
  posts: Array<{ user_id: string; message: string; create_at: number }>,
  usernames: Record<string, string>,
): string {
  if (!posts || posts.length === 0) return '(no messages found)'
  return [...posts]
    .reverse() // newest-first from the API → show oldest-first
    .map((p) => {
      const who = usernames[p.user_id] || `user:${(p.user_id || '').slice(0, 8)}`
      const when = new Date(p.create_at).toISOString().replace('T', ' ').slice(0, 16)
      const text = (p.message || '').replace(/\s*\n\s*/g, ' ').trim() || '(no text / attachment)'
      return `[${when}] ${who}: ${text}`
    })
    .join('\n')
}
