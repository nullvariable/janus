import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Queue, type EventEnvelope } from './queue'

const TIMEOUT_MS = 15 * 60_000

function makeQueue() {
  const dir = mkdtempSync(join(tmpdir(), 'planka-queue-test-'))
  // pushDelayMs=0 so bundles are ready immediately
  const queue = new Queue(dir, 'board-1', 0, TIMEOUT_MS)
  return { queue, dir }
}

let seq = 0
function envelope(cardId: string): EventEnvelope {
  seq++
  return {
    event_id: `ev-${seq}`,
    ts: new Date().toISOString(),
    type: 'mentionInComment',
    board_id: 'board-1',
    card_id: cardId,
    notification_id: `notif-${seq}`,
    comment_id: null,
    actor_user_id: 'user-1',
    actor_name: 'Alice',
    card_name: 'Test card',
    card_url: null,
    summary: 'test event',
    raw: {},
  }
}

test('sweep is a no-op while the in-flight bundle is younger than the timeout', () => {
  const { queue } = makeQueue()
  queue.ingest(envelope('card-1'))
  const [bundle] = queue.listReady()
  queue.markPushed(bundle.bundle_id)

  expect(queue.sweepStaleInFlight()).toBe(0)
  expect(queue.getState().processed_actions['card-1'].in_flight).toBe(bundle.bundle_id)
})

test('sweep abandons a stale in-flight bundle: lock cleared, audit row, next bundle pushes', async () => {
  // Real clock with a 5ms timeout — pushAllowed() reads Date.now() internally,
  // so fast-forwarding the sweep's `now` would put last_stop_at in the future.
  const dir = mkdtempSync(join(tmpdir(), 'planka-queue-test-'))
  const queue = new Queue(dir, 'board-1', 0, 5)
  queue.ingest(envelope('card-1'))
  const [bundle] = queue.listReady()
  queue.markPushed(bundle.bundle_id)
  const notifId = bundle.events[0].notification_id!

  // Agent dies: no events.complete, no Stop. Wait past the timeout.
  await new Promise((r) => setTimeout(r, 15))
  expect(queue.sweepStaleInFlight()).toBe(1)

  // Lock cleared, bundle gone, notifications marked processed (no re-push)
  expect(queue.getState().processed_actions['card-1'].in_flight).toBeNull()
  expect(queue.findBundle(bundle.bundle_id)).toBeNull()
  expect(queue.isNotificationProcessed(notifId)).toBe(true)

  // Audit row with outcome=abandoned
  const audit = readFileSync(join(dir, 'board-1', 'audit.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  const row = audit.find((r) => r.bundle_id === bundle.bundle_id)
  expect(row?.outcome).toBe('abandoned')
  expect(row?.card_id).toBe('card-1')

  // Recovery: a new bundle for the same card is dispatchable — the lock is
  // gone AND the synthetic stop reopened the throttle gate.
  queue.ingest(envelope('card-1'))
  expect(queue.pushAllowed(0)).toBe(true)
  const ready = queue.listReady()
  expect(ready.length).toBe(1)
  expect(queue.markPushed(ready[0].bundle_id)).not.toBeNull()
})

test('sweep clears an orphan lock whose bundle no longer exists', () => {
  const { queue } = makeQueue()
  // Simulate a lock with no pending bundle (state drift)
  const state = queue.getState()
  state.processed_actions['card-2'] = {
    last_action_ts: null,
    last_comment_id_seen: null,
    in_flight: 'ghost-bundle:manual claim',
  }

  expect(queue.sweepStaleInFlight()).toBe(1)
  expect(state.processed_actions['card-2'].in_flight).toBeNull()
})

test('sweep resolves claim()-style "id:description" locks to their bundle', () => {
  const { queue } = makeQueue()
  queue.ingest(envelope('card-3'))
  const [bundle] = queue.listReady()
  queue.claim(bundle.bundle_id, 'debug claim')

  // Younger than timeout: the composite lock must be matched to the live
  // bundle (not treated as an orphan) and left alone.
  expect(queue.sweepStaleInFlight()).toBe(0)
  expect(queue.getState().processed_actions['card-3'].in_flight).toBe(`${bundle.bundle_id}:debug claim`)

  // Past the timeout it abandons like any other stale lock.
  expect(queue.sweepStaleInFlight(Date.now() + TIMEOUT_MS + 1000)).toBe(1)
  expect(queue.getState().processed_actions['card-3'].in_flight).toBeNull()
})
