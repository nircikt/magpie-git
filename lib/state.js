/**
 * State persistence for magpie-git.
 *
 * One JSON file under `~/.config/magpie/magpie-git/watchers.json` (override with
 * `MAGPIE_GIT_STATE`). Writes are atomic (tmp + rename), guarded by an exclusive
 * lockfile (O_EXCL spin), and a `.bak` copy is kept so one corrupt write cannot
 * erase every watcher. The lock makes multi-agent read-modify-write safe.
 *
 * The merge rules are deliberate: configuration fields (enabled, filters,
 * intervalSec, ...) come from disk — a poll cycle's stale snapshot must never
 * resurrect a watcher the user paused or stopped mid-tick.
 */

import { copyFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const STATE_SCHEMA = 1

const CONFIG_FIELDS = [
  'repo', 'sessionId', 'goal', 'goalChain', 'intervalSec', 'enabled', 'autoSession', 'notify',
  'observe', 'isolated', 'workdir', 'filters', 'activeHours', 'maxWakesPerHour', 'batchLimit',
  'cooldownMs', 'kind', 'numbers',
]

export function stateDir() {
  return process.env.MAGPIE_GIT_STATE
    ? String(process.env.MAGPIE_GIT_STATE)
    : join(homedir(), '.config', 'magpie', 'magpie-git')
}

export function stateFile() {
  return join(stateDir(), 'watchers.json')
}

export function emptyState() {
  return { schemaVersion: STATE_SCHEMA, watchers: {}, sessionWakes: {} }
}

/** Read the state file, falling back to the previous good copy, then empty. */
export function readState() {
  for (const file of [stateFile(), `${stateFile()}.bak`]) {
    try {
      const raw = readFileSync(file, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || !parsed.watchers || typeof parsed.watchers !== 'object') continue
      return { ...emptyState(), ...parsed, watchers: parsed.watchers, sessionWakes: parsed.sessionWakes || {} }
    } catch {
      // Try the next candidate.
    }
  }
  return emptyState()
}

/** Write the state atomically; returns true on success, false on I/O failure. */
export function writeState(state) {
  const file = stateFile()
  try {
    mkdirSync(dirname(file), { recursive: true })
    if (existsSync(file)) {
      try { copyFileSync(file, `${file}.bak`) } catch { /* keep going */ }
    }
    const tmp = `${file}.tmp`
    writeFileSync(tmp, `${JSON.stringify({ ...state, schemaVersion: STATE_SCHEMA }, null, 2)}\n`, 'utf8')
    try { rmSync(file, { force: true }) } catch { /* keep going */ }
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/**
 * Merge one watcher's poll result into the stored record.
 *
 * - configuration fields always come from the stored record (the user's latest
 *   pause/edit wins over a tick that started before it),
 * - watermarks are merged per issue number with the stored value winning when
 *   it is newer (an ack written while we polled must not be lost),
 * - poll fields (lastPoll, history, filteredLog, ...) come from the tick.
 */
export function mergePollResult(stored, fresh) {
  if (!stored) return { ...fresh }
  const merged = { ...fresh }
  for (const field of CONFIG_FIELDS) {
    if (stored[field] !== undefined) merged[field] = stored[field]
  }
  merged.watermarks = mergeWatermarks(stored.watermarks, fresh.watermarks)
  // Auto-session pins are written by the delivery observer, not by a poll, so
  // a tick's snapshot must never drop a pin added while it was running.
  const pins = [...new Set([
    ...(Array.isArray(stored.pinnedSessions) ? stored.pinnedSessions : []),
    ...(Array.isArray(fresh.pinnedSessions) ? fresh.pinnedSessions : []),
  ])]
  if (pins.length > 0) merged.pinnedSessions = pins.slice(-100)
  else delete merged.pinnedSessions
  // A tick must never erase a newer error or wake time recorded elsewhere.
  if (stored.lastWake && fresh.lastWake && stored.lastWake > fresh.lastWake) merged.lastWake = stored.lastWake
  merged.lastWakeByNumber = { ...(stored.lastWakeByNumber || {}), ...(fresh.lastWakeByNumber || {}) }
  return merged
}

/** Merge per-item watermarks; the more recent cursor wins per item. */
export function mergeWatermarks(left, right) {
  const out = { ...(left || {}) }
  for (const [number, row] of Object.entries(right || {})) {
    if (!row) continue
    const previous = out[number]
    if (!previous) out[number] = row
    else out[number] = {
      ...previous,
      ...row,
      cursor: String(row.cursor || '') > String(previous.cursor || '') ? row.cursor : previous.cursor,
      handledAt: previous.handledAt && (!row.handledAt || previous.handledAt > row.handledAt)
        ? previous.handledAt
        : row.handledAt,
    }
  }
  return out
}

/** Count of session wake timestamps that are still inside the last hour. */
export function sessionWakesThisHour(sessionWakes, sessionId, now = Date.now()) {
  const list = (sessionWakes || {})[sessionId]
  if (!Array.isArray(list)) return 0
  return list.filter((at) => Number.isFinite(Number(at)) && now - Number(at) < 3_600_000).length
}

/** Record one session wake (pruned to the last hour) and return the new state. */
export function recordSessionWake(sessionWakes, sessionId, now = Date.now()) {
  const next = { ...(sessionWakes || {}) }
  const list = (Array.isArray(next[sessionId]) ? next[sessionId] : [])
    .filter((at) => now - Number(at) < 3_600_000)
  list.push(now)
  next[sessionId] = list
  return next
}

/** Whether the state directory is writable (used by diagnose). */
export function stateWritable() {
  try {
    mkdirSync(stateDir(), { recursive: true })
    const probe = join(stateDir(), '.write-probe')
    writeFileSync(probe, 'ok', 'utf8')
    rmSync(probe, { force: true })
    return true
  } catch {
    return false
  }
}

/** Last-modified time of the state file, or null. */
export function stateMtime() {
  try {
    return statSync(stateFile()).mtime.toISOString()
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ *
 * Cross-process lock. Every mutation goes through `withState`: read the
 * freshest file while holding an exclusive O_EXCL lock, run the mutator,
 * write atomically, release. Stale locks are reclaimed only after a hard
 * timeout so a crashed agent cannot block the queue forever.
 * ------------------------------------------------------------------ */

const LOCK_STALE_MS = 30_000
const LOCK_WAIT_MS = 10_000

function lockPath() {
  return `${stateFile()}.lock`
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function acquireLock(timeoutMs = LOCK_WAIT_MS) {
  mkdirSync(stateDir(), { recursive: true })
  const path = lockPath()
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const fd = openSync(path, 'wx')
      writeFileSync(fd, String(process.pid), 'utf8')
      closeSync(fd)
      return path
    } catch (error) {
      if (error?.code !== 'EEXIST') return null
      let stale = true
      try {
        const age = Date.now() - statSync(path).mtimeMs
        stale = age > LOCK_STALE_MS
      } catch {
        stale = true
      }
      if (stale) {
        try { unlinkSync(path) } catch { /* raced: retry below */ }
        continue
      }
      if (Date.now() >= deadline) return null
      // Yield to the event loop: the holder must be able to finish its async
      // mutator and release the lock. A synchronous spin would starve it.
      await delay(10 + Math.floor(Math.random() * 15))
    }
  }
}

function releaseLock(path) {
  try { unlinkSync(path) } catch { /* already gone */ }
}

/**
 * Serialize a state mutation across every agent/process on this machine.
 * `fn(state)` may mutate in place or return a replacement; the result is
 * persisted and returned. Returns `{ ok:false, error }` rather than throwing
 * when the lock or the write cannot be obtained.
 */
export async function withState(fn, { timeoutMs = LOCK_WAIT_MS } = {}) {
  const lock = await acquireLock(timeoutMs)
  if (!lock) return { ok: false, error: `状态文件被其他 agent 占用，${timeoutMs}ms 后仍未拿到锁` }
  try {
    const state = readState()
    const result = await fn(state)
    const value = result && typeof result === 'object' && 'state' in result ? result.state : state
    if (!writeState(value)) return { ok: false, error: '状态写盘失败，检查状态目录权限' }
    return { ok: true, value: result && typeof result === 'object' && 'state' in result ? result.result : result, state: value }
  } finally {
    releaseLock(lock)
  }
}

/** Claim metadata helpers used by `git_poll`. */
export function claimOf(watcher) {
  const claim = watcher?.claim
  if (!claim || typeof claim !== 'object') return null
  if (claim.expiresAt && Date.parse(claim.expiresAt) < Date.now()) return null
  return claim
}

export function makeClaim(agent, ttlMs = 15 * 60_000) {
  return {
    agent: String(agent || 'unknown').slice(0, 120),
    at: new Date().toISOString(),
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
  }
}
