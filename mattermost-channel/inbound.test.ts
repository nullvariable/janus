import { expect, test } from 'bun:test'
import {
  classifyInbound,
  isImageAttachment,
  appendImageRefs,
  appendFileRefs,
  composeInboundContent,
  applyInboundPrefix,
  formatChannelPosts,
  parseSystemEventAllowlist,
  isSuppressedSystemPost,
} from './inbound'

test('plain message is chat', () => {
  expect(classifyInbound('hello agent')).toEqual({ mode: 'chat' })
  expect(classifyInbound('')).toEqual({ mode: 'chat' })
})

test('a bang with no content is a graceful stop', () => {
  expect(classifyInbound('!')).toEqual({ mode: 'stop' })
  expect(classifyInbound('   !   ')).toEqual({ mode: 'stop' })
})

test('a bang command strips the bang and following whitespace', () => {
  expect(classifyInbound('!/clear')).toEqual({ mode: 'command', cmd: '/clear' })
  expect(classifyInbound('! /compact')).toEqual({ mode: 'command', cmd: '/compact' })
  expect(classifyInbound('  !/history  ')).toEqual({ mode: 'command', cmd: '/history' })
  expect(classifyInbound('!/model foo')).toEqual({ mode: 'command', cmd: '/model foo' })
})

test('a bang that is not at the start is chat', () => {
  expect(classifyInbound('this is not! a command')).toEqual({ mode: 'chat' })
  expect(classifyInbound('wait!')).toEqual({ mode: 'chat' })
})

test('isImageAttachment matches by mime type', () => {
  expect(isImageAttachment({ mime_type: 'image/png' })).toBe(true)
  expect(isImageAttachment({ mime_type: 'image/jpeg', extension: 'jpg' })).toBe(true)
  expect(isImageAttachment({ mime_type: 'application/pdf', extension: 'pdf' })).toBe(false)
  expect(isImageAttachment({ mime_type: 'text/plain' })).toBe(false)
})

test('isImageAttachment falls back to extension', () => {
  expect(isImageAttachment({ extension: 'PNG' })).toBe(true)
  expect(isImageAttachment({ extension: '.webp' })).toBe(true)
  expect(isImageAttachment({ extension: 'docx' })).toBe(false)
  expect(isImageAttachment({})).toBe(false)
})

test('appendImageRefs adds paths so extract_image_refs can find them', () => {
  expect(appendImageRefs('look at this', ['/a/b.png'])).toBe('look at this [image: /a/b.png]')
  expect(appendImageRefs('', ['/a/b.png'])).toBe('[image: /a/b.png]')
  expect(appendImageRefs('caption', ['/a/1.png', '/a/2.jpg']))
    .toBe('caption [image: /a/1.png] [image: /a/2.jpg]')
  expect(appendImageRefs('no images', [])).toBe('no images')
  expect(appendImageRefs('skip blanks', ['', '  '])).toBe('skip blanks')
})

test('appendFileRefs tags non-image files so the agent can open them', () => {
  expect(appendFileRefs('here you go', ['/in/report.pdf'])).toBe('here you go [file: /in/report.pdf]')
  expect(appendFileRefs('', ['/in/memo.m4a'])).toBe('[file: /in/memo.m4a]')
  expect(appendFileRefs('two', ['/in/a.pdf', '/in/b.csv']))
    .toBe('two [file: /in/a.pdf] [file: /in/b.csv]')
  expect(appendFileRefs('none', [])).toBe('none')
})

test('composeInboundContent appends image then file refs to the message', () => {
  expect(composeInboundContent('see attached', { images: ['/in/shot.png'], files: ['/in/doc.pdf'] }))
    .toBe('see attached [image: /in/shot.png] [file: /in/doc.pdf]')
  expect(composeInboundContent('plain text', { images: [], files: [] })).toBe('plain text')
})

test('composeInboundContent makes an image-only post non-empty', () => {
  // Regression: a screenshot with no caption must not arrive as empty content
  // on the Claude Code notification path.
  const out = composeInboundContent('', { images: ['/agents/myagent/incoming/p1-shot.png'], files: [] })
  expect(out).toBe('[image: /agents/myagent/incoming/p1-shot.png]')
  expect(out.trim().length).toBeGreaterThan(0)
})

test('formatChannelPosts renders oldest-first with usernames', () => {
  const posts = [
    { user_id: 'u2', message: 'the later one', create_at: 1751558400000 }, // API: newest first
    { user_id: 'u1', message: 'the earlier one', create_at: 1751554800000 },
  ]
  const out = formatChannelPosts(posts, { u1: 'alice', u2: 'bot' })
  expect(out.indexOf('the earlier one')).toBeLessThan(out.indexOf('the later one'))
  expect(out).toContain('alice: the earlier one')
  expect(out).toContain('bot: the later one')
})

test('system posts are suppressed by default (join/leave noise)', () => {
  const allow = parseSystemEventAllowlist(undefined)
  expect(isSuppressedSystemPost('system_join_channel', allow)).toBe(true)
  expect(isSuppressedSystemPost('system_leave_channel', allow)).toBe(true)
  expect(isSuppressedSystemPost('system_add_to_channel', allow)).toBe(true)
  expect(isSuppressedSystemPost('system_header_change', allow)).toBe(true)
})

test('regular chat posts are never suppressed', () => {
  const allow = parseSystemEventAllowlist(undefined)
  expect(isSuppressedSystemPost('', allow)).toBe(false)
  expect(isSuppressedSystemPost(undefined, allow)).toBe(false)
  // custom (non-system) post types pass through too
  expect(isSuppressedSystemPost('custom_matterpoll', allow)).toBe(false)
})

test('MATTERMOST_ALLOW_SYSTEM_EVENTS=all forwards every system post', () => {
  const allow = parseSystemEventAllowlist('all')
  expect(isSuppressedSystemPost('system_join_channel', allow)).toBe(false)
  expect(isSuppressedSystemPost('system_channel_deleted', allow)).toBe(false)
})

test('a type list forwards only those system events', () => {
  const allow = parseSystemEventAllowlist('system_join_channel, System_Leave_Channel')
  expect(isSuppressedSystemPost('system_join_channel', allow)).toBe(false)
  expect(isSuppressedSystemPost('SYSTEM_LEAVE_CHANNEL', allow)).toBe(false)
  expect(isSuppressedSystemPost('system_add_to_channel', allow)).toBe(true)
})

test('parseSystemEventAllowlist treats blank/whitespace specs as deny-all', () => {
  for (const spec of [undefined, '', '  ', ',,']) {
    const allow = parseSystemEventAllowlist(spec)
    expect(allow).not.toBe('all')
    expect(isSuppressedSystemPost('system_join_channel', allow)).toBe(true)
  }
})

test('an unset/blank inbound prefix leaves the message byte-identical', () => {
  const msg = 'today I recorded a memo [file: /agents/myagent/incoming/x.m4a]'
  for (const prefix of [undefined, '', '   ', '\n\t']) {
    expect(applyInboundPrefix(msg, prefix)).toBe(msg)
    expect(applyInboundPrefix(msg, prefix, { singleLine: true })).toBe(msg)
  }
  // an empty body with no prefix stays empty (no stray separator)
  expect(applyInboundPrefix('', undefined)).toBe('')
})

test('a set inbound prefix leads the body, blank line by default', () => {
  expect(applyInboundPrefix('the memo', 'Follow the spec.')).toBe('Follow the spec.\n\nthe memo')
  // surrounding whitespace on the prefix is trimmed, the body is not
  expect(applyInboundPrefix('  the memo  ', '  Follow the spec.  ')).toBe(
    'Follow the spec.\n\n  the memo  ',
  )
})

test('singleLine keeps the tmux-inject payload on one visual line', () => {
  const out = applyInboundPrefix('the memo', 'Follow the spec.', { singleLine: true })
  expect(out).toBe('Follow the spec. the memo')
  expect(out).not.toContain('\n')
})

test('formatChannelPosts handles empty, unknown users, and blank messages', () => {
  expect(formatChannelPosts([], {})).toBe('(no messages found)')
  const out = formatChannelPosts(
    [{ user_id: 'abcdefghijkl', message: '', create_at: 1751554800000 }],
    {},
  )
  expect(out).toContain('user:abcdefgh')
  expect(out).toContain('(no text / attachment)')
})
