import { expect, test } from 'bun:test'
import { allowed, authenticate, decodeWhoIs, makeWhoIs, parseAllow, parseTsnetConfig, resolvePeer, verifyService } from './tailscale-auth'
const raw = { Node: { StableID: 'node-fixture', Hostinfo: { Hostname: 'mm-device' }, Tags: [] }, UserProfile: { LoginName: 'agent@example.invalid' } }
const identity = decodeWhoIs(raw)
const base = { MATTERMOST_TSNET_AUTHKEY: 'tskey-auth-PLACEHOLDER', MATTERMOST_TSNET_LISTEN: ':8443', MATTERMOST_TSNET_ALLOW: 'user:agent@example.invalid' }
const config = (env: Record<string, string | undefined>) => parseTsnetConfig(env, '/state', 'abcdefgh1234')
test('no TSNET env means no configuration', () => {
  expect(config({})).toBeUndefined()
  expect(config({ MATTERMOST_URL: 'https://mm.example.invalid' })).toBeUndefined()
})
test('locked config defaults and independent halves', () => {
  expect(config(base)).toEqual({ authKey: base.MATTERMOST_TSNET_AUTHKEY, port: 8443, allow: ['user:agent@example.invalid'], hostname: 'mattermost-mcp-abcdefgh', stateDir: '/state/tsnet', expectedDevice: undefined, controlURL: undefined })
  expect(config({ MATTERMOST_TSNET_AUTHKEY: base.MATTERMOST_TSNET_AUTHKEY, MATTERMOST_TSNET_EXPECT_MM_DEVICE: 'mm-device' })?.port).toBeUndefined()
  expect(config({ ...base, MATTERMOST_TSNET_EXPECT_MM_DEVICE: 'mm-device', MATTERMOST_TSNET_STATE_DIR: '/custom', MATTERMOST_TSNET_HOSTNAME: 'bridge', MATTERMOST_TSNET_CONTROL_URL: 'http://127.0.0.1:8080' })?.stateDir).toBe('/custom')
})
for (const [name, patch] of Object.entries({
  'missing allow': { MATTERMOST_TSNET_ALLOW: undefined }, 'empty allow': { MATTERMOST_TSNET_ALLOW: ' ' },
  'missing key': { MATTERMOST_TSNET_AUTHKEY: undefined }, 'bad key': { MATTERMOST_TSNET_AUTHKEY: 'invalid' },
  'zero port': { MATTERMOST_TSNET_LISTEN: ':0' }, 'oversize port': { MATTERMOST_TSNET_LISTEN: ':65536' },
  'host binding': { MATTERMOST_TSNET_LISTEN: '0.0.0.0:8443' }, 'unknown variable': { MATTERMOST_TSNET_TYPO: 'yes' },
  'invalid rule': { MATTERMOST_TSNET_ALLOW: 'email:agent' }, 'invalid hostname': { MATTERMOST_TSNET_HOSTNAME: '../bridge' },
  'invalid control': { MATTERMOST_TSNET_CONTROL_URL: 'file:///etc/hosts' },
})) test(`config fails closed: ${name}`, () => expect(() => config({ ...base, ...patch })).toThrow())
test('orphan settings fail', () => {
  expect(() => config({ MATTERMOST_TSNET_AUTHKEY: base.MATTERMOST_TSNET_AUTHKEY })).toThrow()
  expect(() => config({ MATTERMOST_TSNET_STATE_DIR: '/state' })).toThrow()
})
test('allowlist grammar, exact matching and OR semantics', () => {
  for (const rule of ['*', 'user:agent@example.invalid', 'device:MM-DEVICE']) expect(allowed(identity, parseAllow(rule))).toBe(true)
  expect(allowed({ ...identity, tags: ['tag:agents'] }, parseAllow('tag:agents'))).toBe(true)
  expect(allowed(identity, parseAllow(' tag:other, device:mm-device '))).toBe(true)
  for (const rule of ['user:Agent@example.invalid', 'user:agent', 'device:mm', 'tag:agents']) expect(allowed(identity, parseAllow(rule))).toBe(false)
  expect(allowed(identity, [])).toBe(false)
  expect(allowed({ ...identity, id: '' }, ['*'])).toBe(false)
  expect(allowed({ ...identity, tags: ['tag:agents'] }, ['user:agent@example.invalid'])).toBe(false)
  for (const rule of ['', 'user:', 'tag:tag:agents', 'device:', '*,', 'user:agent *']) expect(() => parseAllow(rule)).toThrow()
})
test('WhoIs adapter validates address, response schema and failure', async () => {
  const paths: string[] = []
  const whois = makeWhoIs(async path => { paths.push(path); return raw })
  expect(await whois('100.64.0.10')).toEqual(identity)
  expect(await whois('fd7a:115c:a1e0::1')).toEqual(identity)
  expect(paths).toEqual(['/localapi/v0/whois?addr=100.64.0.10', '/localapi/v0/whois?addr=fd7a%3A115c%3Aa1e0%3A%3A1'])
  await expect(whois('mm-device')).rejects.toThrow()
  for (const value of [{}, { Node: {} }, { ...raw, Node: { ...raw.Node, Tags: [1] } }]) await expect(makeWhoIs(async () => value)('100.64.0.10')).rejects.toThrow()
  await expect(makeWhoIs(async () => { throw new Error('offline') })('100.64.0.10')).rejects.toThrow()
})
test('missing source, spoofed lists, unknown WhoIs and disallowed identities deny and log', async () => {
  const logs: string[] = []
  for (const value of ['', '100.64.0.1, 100.64.0.2', 'mm-device']) expect(await authenticate(new Headers({ 'x-forwarded-for': value }), async () => identity, ['*'], s => logs.push(s))).toBeUndefined()
  const headers = new Headers({ 'x-forwarded-for': '100.64.0.10' })
  expect(await authenticate(headers, async () => { throw new Error('secret') }, ['*'], s => logs.push(s))).toBeUndefined()
  expect(await authenticate(headers, async () => identity, ['tag:other'], s => logs.push(s))).toBeUndefined()
  expect(logs.length).toBe(5)
  expect(logs.join('')).not.toContain('secret')
  expect(await authenticate(headers, async () => identity, ['*'], s => logs.push(s))).toEqual(identity)
})
test('service accepts expected hostname, refuses mismatch, replacement and unknown', async () => {
  expect(await verifyService('100.64.0.10', 'MM-DEVICE.', async () => identity)).toEqual(identity)
  await expect(verifyService('100.64.0.10', 'other', async () => identity)).rejects.toThrow('mismatch')
  await expect(verifyService('100.64.0.10', 'mm-device', async () => identity, 'old-node')).rejects.toThrow('mismatch')
  await expect(verifyService('100.64.0.10', 'mm-device', async () => { throw new Error('unknown') })).rejects.toThrow()
})
test('netmap resolution pins peer IP without ambient DNS', () => {
  const peer = { DNSName: 'mm-device.example.invalid.', TailscaleIPs: ['100.64.0.10'] }
  const status = { Peer: { one: peer } }
  for (const host of ['mm-device', 'mm-device.example.invalid', '100.64.0.10']) expect(resolvePeer(status, host)).toBe('100.64.0.10')
  expect(() => resolvePeer(status, 'public.example.invalid')).toThrow()
  expect(() => resolvePeer({ Peer: { one: peer, two: peer } }, 'mm-device')).toThrow()
})
