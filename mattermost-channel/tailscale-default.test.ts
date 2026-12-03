import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

// Exercise the actual entry point against main, replacing only external MM I/O
// and relocating its scratch directories. Optional imports are deliberate traps.
test('unset TSNET env: stdio initialize and five-tool schema are byte-identical to main, no optional module loaded', async () => {
  const dir = await mkdtemp(join(import.meta.dir, '.tsnet-test-'))
  const git = Bun.spawn(['git', 'show', 'main:mattermost-channel/server.ts'], { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe' })
  const baseline = await new Response(git.stdout).text()
  expect(await git.exited).toBe(0)
  async function run(source: string, name: string) {
    source = source.replace(/import \{ MattermostClient[^\n]+\n/, 'class MattermostClient { async connect() {} }\n')
      .replaceAll("from './", "from '../")
      .replaceAll("import('./tailscale-auth.js')", "Promise.reject(new Error('disabled auth module loaded'))")
      .replaceAll("import('./tailscale-runtime.js')", "Promise.reject(new Error('disabled runtime module loaded'))")
      .replace('`/tmp/mm-channel-dedup-${MATTERMOST_CHANNEL_ID}`', JSON.stringify(join(dir, 'dedup')))
      .replace("'/tmp/mattermost-typing'", JSON.stringify(join(dir, 'typing')))
    const path = join(dir, name + '.ts')
    await Bun.write(path, source)
    const proc = Bun.spawn([process.execPath, path], { cwd: import.meta.dir,
      env: { PATH: process.env.PATH, MATTERMOST_STATE_DIR: dir, MATTERMOST_URL: 'https://mm.example.invalid', MATTERMOST_BOT_TOKEN: 'fixture-token', MATTERMOST_CHANNEL_ID: 'fixture-channel' }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    const reader = proc.stdout.getReader()
    let buffer = ''
    async function request(message: unknown) {
      proc.stdin.write(JSON.stringify(message) + '\n')
      await proc.stdin.flush()
      while (!buffer.includes('\n')) {
        const next = await reader.read()
        if (next.done) throw new Error('stdio closed: ' + await new Response(proc.stderr).text())
        buffer += new TextDecoder().decode(next.value)
      }
      const end = buffer.indexOf('\n')
      const line = buffer.slice(0, end + 1)
      buffer = buffer.slice(end + 1)
      return line
    }
    try {
      const init = await request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } })
      const list = await request({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      expect(JSON.parse(list).result.tools.map((tool: any) => tool.name)).toEqual(['reply', 'post', 'react', 'history', 'search'])
      return init + list
    } finally { proc.kill(); await proc.exited; reader.releaseLock() }
  }
  try { expect(await run(await Bun.file(join(import.meta.dir, 'server.ts')).text(), 'current')).toBe(await run(baseline, 'baseline')) }
  finally { await rm(dir, { recursive: true, force: true }) }
}, 10000)
