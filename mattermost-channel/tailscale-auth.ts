import { join } from 'node:path'
import { isIP } from 'node:net'

export interface TsnetConfig {
  authKey: string
  port?: number
  allow: string[]
  hostname: string
  stateDir: string
  expectedDevice?: string
  controlURL?: string
}
const prefix = 'MATTERMOST_TSNET_'
const names = ['AUTHKEY', 'LISTEN', 'ALLOW', 'HOSTNAME', 'STATE_DIR', 'EXPECT_MM_DEVICE', 'CONTROL_URL']
export const hostname = (value: string) => value.toLowerCase().replace(/\.$/, '')
const validHost = (value: string) => value.length <= 253 && value.split('.').every(label =>
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))

export function parseAllow(value: string): string[] {
  const rules = value.split(',').map(x => x.trim())
  if (rules.some(x => x !== '*' && !/^user:[^\s,:]+$/.test(x)
    && !/^tag:[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(x)
    && !(x.startsWith('device:') && validHost(x.slice(7))))) {
    throw new Error('Invalid MATTERMOST_TSNET_ALLOW rule')
  }
  return rules
}

export function parseTsnetConfig(env: Record<string, string | undefined>, stateDir: string, channel: string): TsnetConfig | undefined {
  const keys = Object.keys(env).filter(k => k.startsWith(prefix) && env[k] !== undefined)
  if (!keys.length) return undefined
  if (keys.some(k => !names.includes(k.slice(prefix.length)))) throw new Error('Unknown MATTERMOST_TSNET_ variable')
  for (const key of keys) if (!env[key]?.trim()) throw new Error(`${key} must not be empty`)
  const get = (key: string) => env[prefix + key]?.trim()
  const listen = get('LISTEN'), expectedDevice = get('EXPECT_MM_DEVICE')
  if (!listen && !expectedDevice) throw new Error('TSNET requires LISTEN or EXPECT_MM_DEVICE')
  const authKey = get('AUTHKEY')
  if (!authKey?.startsWith('tskey-')) throw new Error('MATTERMOST_TSNET_AUTHKEY is required (tskey-...)')
  let port: number | undefined
  if (listen) {
    if (!/^:[0-9]+$/.test(listen) || Number(listen.slice(1)) < 1 || Number(listen.slice(1)) > 65535) {
      throw new Error('MATTERMOST_TSNET_LISTEN must be :1 through :65535')
    }
    port = Number(listen.slice(1))
    if (!get('ALLOW')) throw new Error('MATTERMOST_TSNET_ALLOW is required for LISTEN (deny by default)')
  } else if (get('ALLOW')) throw new Error('MATTERMOST_TSNET_ALLOW requires LISTEN')
  const nodeName = get('HOSTNAME') ?? `mattermost-mcp-${channel.slice(0, 8)}`
  if (!validHost(nodeName) || nodeName.includes('.')) throw new Error('Invalid MATTERMOST_TSNET_HOSTNAME')
  if (expectedDevice && !validHost(hostname(expectedDevice))) throw new Error('Invalid MATTERMOST_TSNET_EXPECT_MM_DEVICE')
  const controlURL = get('CONTROL_URL')
  if (controlURL) {
    const u = new URL(controlURL)
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.hash) throw new Error('Invalid MATTERMOST_TSNET_CONTROL_URL')
  }
  return { authKey, port, allow: get('ALLOW') ? parseAllow(get('ALLOW')!) : [], hostname: nodeName,
    stateDir: get('STATE_DIR') ?? join(stateDir, 'tsnet'), expectedDevice, controlURL }
}

export interface Identity { id: string; device: string; login?: string; tags: string[] }
export type WhoIs = (ip: string) => Promise<Identity>
export function decodeWhoIs(raw: any): Identity {
  const node = raw?.Node
  if (!node || typeof node.StableID !== 'string' || !node.StableID || typeof node.Hostinfo?.Hostname !== 'string'
    || !node.Hostinfo.Hostname || (node.Tags !== undefined && (!Array.isArray(node.Tags) || node.Tags.some((x: unknown) => typeof x !== 'string')))) {
    throw new Error('WhoIs returned an unknown or malformed identity')
  }
  return { id: node.StableID, device: hostname(node.Hostinfo.Hostname),
    login: typeof raw.UserProfile?.LoginName === 'string' ? raw.UserProfile.LoginName : undefined, tags: node.Tags ?? [] }
}
export function allowed(identity: Identity, rules: string[]): boolean {
  if (!identity.id || !identity.device) return false
  return rules.some(rule => rule === '*' ||
    (rule.startsWith('user:') && identity.tags.length === 0 && identity.login === rule.slice(5)) ||
    (rule.startsWith('tag:') && identity.tags.includes(rule)) ||
    (rule.startsWith('device:') && identity.device === hostname(rule.slice(7))))
}
export function makeWhoIs(local: (path: string) => Promise<unknown>): WhoIs {
  return async ip => {
    if (!isIP(ip)) throw new Error('WhoIs requires a literal IP')
    return decodeWhoIs(await local(`/localapi/v0/whois?addr=${encodeURIComponent(ip)}`))
  }
}
export async function authenticate(headers: Headers, whois: WhoIs, rules: string[], log: (s: string) => void): Promise<Identity | undefined> {
  try {
    // Serve replaces this header; reject lists, missing values and hostnames.
    const ip = headers.get('x-forwarded-for') ?? ''
    if (!isIP(ip)) throw new Error('missing or invalid source address')
    const identity = await whois(ip)
    if (!allowed(identity, rules)) throw new Error('identity is not allowlisted')
    return identity
  } catch { log('[tsnet] inbound denied: unknown or disallowed tailnet identity'); return undefined }
}
export async function verifyService(ip: string, expected: string, whois: WhoIs, pinnedID?: string): Promise<Identity> {
  const identity = await whois(ip)
  if (identity.device !== hostname(expected) || (pinnedID && identity.id !== pinnedID)) {
    throw new Error('Mattermost tailnet device mismatch; connection refused')
  }
  return identity
}

// Resolve only against the child's authenticated netmap; never use ambient DNS.
export function resolvePeer(status: any, host: string): string {
  const name = hostname(host.replace(/^\[|\]$/g, ''))
  const peers = Object.values(status?.Peer ?? {}) as any[]
  const matches = peers.filter(p => (p.TailscaleIPs ?? []).includes(name) || hostname(p.DNSName ?? '') === name ||
    (!name.includes('.') && hostname(p.DNSName ?? '').split('.')[0] === name))
  if (matches.length !== 1) throw new Error('Mattermost host must resolve to exactly one tailnet peer')
  const ip = isIP(name) ? name : matches[0].TailscaleIPs?.find((x: string) => isIP(x))
  if (!ip) throw new Error('Mattermost peer has no tailnet address')
  return ip
}
