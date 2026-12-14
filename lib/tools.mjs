/**
 * magpie-git tools. Short names here; the magpie host adds its own prefix.
 *
 * Multi-agent safety:
 *  - watchers are global, keyed `kind:repo`, never per-session — so a fresh
 *    item surfaces once to the whole install, not N times.
 *  - git_poll atomically claims items with a 15-minute lease via withState;
 *    two agents polling at once cannot both claim the same item.
 *  - git_watch_ack writes an ack label + advances the watermark, so a handled
 *    item never comes back until it changes.
 */

import * as gh from './gh.js'
import * as S from './state.js'
import * as W from './watch.js'
import { redact, shortText } from './redact.js'
import { releaseChecklist, renderReleaseChecklist } from './release.js'

const ACK_LABEL = 'magpie-git:done'
const LEASE_MS = 15 * 60_000

function isValidRepo(repo) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || ''))
}

function watcherId(kind, repo) {
  return `${kind}:${repo}`
}

function redactDeep(value) {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(redactDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = redactDeep(item)
    return out
  }
  return value
}

function json(value) {
  return { text: JSON.stringify(redactDeep(value), null, 2) }
}

function argString(args, key, fallback = '') {
  const value = args?.[key]
  return value == null ? fallback : String(value)
}

function argBool(args, key, fallback = false) {
  const value = args?.[key]
  return typeof value === 'boolean' ? value : fallback
}

function argNum(args, key, fallback) {
  const value = args?.[key]
  const num = Number(value)
  return Number.isFinite(num) && value !== '' && value !== null && value !== undefined ? num : fallback
}

function makeWatcher(kind, repo, args) {
  return {
    id: watcherId(kind, repo),
    repo,
    kind,
    goal: argString(args, 'goal'),
    goalChain: argString(args, 'goalChain'),
    intervalSec: Math.min(3600, Math.max(30, argNum(args, 'intervalSec', 300))),
    enabled: true,
    observe: argBool(args, 'observe', false),
    numbers: Array.isArray(args?.numbers) ? args.numbers.map(Number).filter(Number.isFinite) : [],
    filters: W.normalizeFilters({
      labels: args?.labels,
      ignoreLabels: args?.ignoreLabels,
      trustedBots: args?.trustedBots,
      onlyNewComments: args?.onlyNewComments,
      skipClosed: args?.skipClosed,
      skipBots: args?.skipBots,
      skipDrafts: args?.skipDrafts,
    }),
    activeHours: args?.activeHours ? String(args.activeHours) : null,
    activeHoursRanges: W.parseActiveHours(args?.activeHours),
    maxWakesPerHour: Math.min(24, Math.max(1, argNum(args, 'maxWakesPerHour', W.DEFAULTS.maxWakesPerHour))),
    batchLimit: Math.min(20, Math.max(1, argNum(args, 'batchLimit', W.DEFAULTS.batchLimit))),
    watermarks: {},
    lastWakeByNumber: {},
    claim: null,
    history: [],
    filteredLog: [],
    lastPoll: null,
    lastWake: null,
    lastError: null,
    lastDeferred: null,
  }
}

/** Detect fresh items for one watcher. No state writes here (caller owns the lock). */
async function detect(watcher, me) {
  const now = new Date()
  const fresh = []
  if (watcher.kind === 'pr') {
    const pulls = await gh.listOpenPulls(watcher.repo)
    if (!pulls.ok) return { error: shortText(pulls.error) }
    for (const pr of pulls.value) {
      if (watcher.numbers.length && !watcher.numbers.includes(Number(pr.number))) continue
      if (!watcher.numbers.length && me && String(pr.user?.login || '').toLowerCase() !== me.toLowerCase()) continue
      const key = `pr:${pr.number}`
      const prev = watcher.watermarks[key] || { cursor: W.prCursor({ commentId: 0, reviewId: 0, headSha: '' }) }
      const parsed = W.parsePrCursor(prev.cursor)
      const comments = await gh.listPullComments(watcher.repo, pr.number, 10)
      if (!comments.ok) continue
      const newComments = W.pickNewComments(comments.value, parsed, me)
      const reviews = await gh.listPullReviews(watcher.repo, pr.number, 10)
      if (!reviews.ok) continue
      const newReviews = W.pickNewReviews(reviews.value, parsed, me)
      const commits = await gh.listPullCommits(watcher.repo, pr.number, 1)
      if (!commits.ok) continue
      const headSha = String(commits.value?.[0]?.sha || '')
      const newCommit = Boolean(headSha) && Boolean(parsed.headSha) && headSha !== parsed.headSha
        && W.foreignCommit(commits.value[0], me)
      if (!newComments.length && !newReviews.length && !newCommit) continue
      fresh.push({
        kind: 'pr', number: pr.number, title: pr.title,
        html_url: pr.html_url || `https://github.com/${watcher.repo}/pull/${pr.number}`,
        comments: newComments, reviews: newReviews, newCommit, cursor: prev.cursor, key,
      })
    }
  } else {
    const issues = await gh.listIssues(watcher.repo)
    if (!issues.ok) return { error: shortText(issues.error) }
    for (const item of issues.value) {
      if (item.pull_request) continue
      const reason = W.filterReason(item, watcher.filters)
      if (reason) continue
      const cursor = W.issueCursor(item)
      const key = String(item.number)
      const prev = watcher.watermarks[key]
      if (!W.isNewerCursor(cursor, prev?.cursor)) continue
      fresh.push({ kind: 'issue', number: item.number, title: item.title, body: item.body,
        html_url: item.html_url || `https://github.com/${watcher.repo}/issues/${item.number}`, cursor, key })
    }
  }
  return { fresh }
}

export function createTools({ fetcher, directory, options }) {
  const tools = {}

  tools.git_watch_start = {
    description: 'Register a global GitHub watcher (issues or PRs). Shared by every agent: one watcher per repo, one delivery per item. Use git_poll to fetch fresh items.',
    args: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'owner/name' },
        kind: { type: 'string', enum: ['issue', 'pr'], description: 'issue watcher or PR watcher (default issue)' },
        goal: { type: 'string', description: 'What the polling agent should do with fresh items.' },
        goalChain: { type: 'string', description: 'Instruction chain the agent runs after claiming an item.' },
        numbers: { type: 'array', items: { type: 'number' }, description: 'Pin specific PR numbers; empty = your own open PRs.' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Only items with one of these labels.' },
        ignoreLabels: { type: 'array', items: { type: 'string' }, description: 'Skip items with any of these labels.' },
        onlyNewComments: { type: 'boolean', description: 'Wake only on new comments.' },
        skipBots: { type: 'boolean', description: 'Skip bot authors (default true).' },
        activeHours: { type: 'string', description: 'Only deliver inside these windows, e.g. "09:00-12:00".' },
        observe: { type: 'boolean', description: 'Observe only; never claim.' },
        batchLimit: { type: 'number', description: 'Max items per poll (default 5).' },
        maxWakesPerHour: { type: 'number', description: 'Per-watcher delivery cap (default 6).' },
      },
      required: ['repo'],
      additionalProperties: false,
    },
    async execute(args, ctx = {}) {
      const repo = String(args?.repo || '').trim()
      if (!isValidRepo(repo)) throw new Error('repo 要写成 owner/name')
      const kind = args?.kind === 'pr' ? 'pr' : 'issue'
      const check = await gh.getRepo(repo)
      if (!check.ok) throw new Error(`读不到仓库 ${repo}: ${check.error}`)
      const id = watcherId(kind, repo)
      const fresh = makeWatcher(kind, repo, args)
      const result = await S.withState((state) => {
        const old = state.watchers[id]
        state.watchers[id] = old ? { ...old, ...fresh, id, watermarks: old.watermarks || {}, enabled: true } : fresh
        return { id, repo, kind }
      })
      if (!result.ok) throw new Error(result.error)
      return json({ status: 'registered', id, repo, kind, observe: fresh.observe, note: '全局共享；另一个 agent 也会看到同一条 watcher。用 git_poll 拉取新条目。' })
    },
  }

  tools.git_watch_stop = {
    description: 'Stop and delete a global watcher (all agents lose it).',
    args: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'owner/name' },
        kind: { type: 'string', enum: ['issue', 'pr'], description: 'which watcher (default issue)' },
      },
      required: ['repo'],
      additionalProperties: false,
    },
    async execute(args) {
      const repo = String(args?.repo || '').trim()
      const id = watcherId(args?.kind === 'pr' ? 'pr' : 'issue', repo)
      const result = await S.withState((state) => {
        const existed = Boolean(state.watchers[id])
        delete state.watchers[id]
        return { existed }
      })
      if (!result.ok) throw new Error(result.error)
      return json({ status: result.value.existed ? 'stopped' : 'absent', id })
    },
  }

  tools.git_poll = {
    description: 'Poll registered watchers and atomically claim fresh items for this agent. Call this when you want work; claimed items stay yours for 15 minutes. Process them, then call git_watch_ack to close them.',
    args: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Only poll this owner/name; omit for all.' },
        agent: { type: 'string', description: 'Your agent name, recorded on the claim.' },
        limit: { type: 'number', description: 'Max items to claim this call (default 5).' },
        releaseStale: { type: 'boolean', description: 'Release other agents expired claims (default true).' },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(args, ctx = {}) {
      const limit = Math.min(20, Math.max(1, argNum(args, 'limit', 5)))
      const agentName = argString(args, 'agent', 'unknown')
      const onlyRepo = String(args?.repo || '').trim()
      const me = await gh.getLogin()
      // Snapshot which watchers exist under the lock, detect outside it (gh is
      // slow), then re-claim under a fresh lock so two agents cannot double-claim.
      const snapshot = await S.withState((state) => Object.values(state.watchers)
        .filter((w) => w && w.enabled !== false && (!onlyRepo || w.repo === onlyRepo))
        .map((w) => ({ ...w })))
      if (!snapshot.ok) throw new Error(snapshot.error)
      const candidates = []
      for (const w of snapshot.value) {
        const detected = await detect(w, me)
        if (detected.error) { candidates.push({ id: w.id, error: detected.error }); continue }
        candidates.push({ id: w.id, fresh: detected.fresh })
      }
      const out = await S.withState((state) => {
          const claimed = []
          const errors = []
          for (const row of candidates) {
            const watcher = state.watchers[row.id]
            if (!watcher || watcher.enabled === false) continue
            if (row.error) { watcher.lastError = row.error; errors.push({ id: row.id, error: row.error }); continue }
            // Re-run freshness against current watermarks: another agent may
            // have acked between detect() and now.
            const confirmed = row.fresh.filter((item) => {
              const prev = watcher.watermarks[item.key]
              return W.isNewerCursor(item.cursor, prev?.cursor)
            })
            const active = S.claimOf(watcher)
            if (active && active.agent !== agentName && args?.releaseStale !== true) continue
            const claimable = confirmed.filter((item) => {
              const last = watcher.lastWakeByNumber?.[String(item.number)]
              return !last || Date.now() - Number(last) > W.DEFAULTS.cooldownMs
            }).slice(0, limit)
            if (!claimable.length) continue
            watcher.claim = S.makeClaim(agentName, LEASE_MS)
            for (const item of claimable) {
              watcher.lastWakeByNumber = W.markWoken(watcher.lastWakeByNumber, item.number)
              claimed.push({ ...item, repo: watcher.repo, claim: watcher.claim, goal: watcher.goal, goalChain: watcher.goalChain,
                prompt: watcher.goalChain || watcher.goal || W.renderWakeText({ repo: watcher.repo, items: [item], goal: watcher.goal }) })
            }
            watcher.lastPoll = new Date().toISOString()
            watcher.lastWake = watcher.lastPoll
          }
          return { claimed, errors }
        })
      if (!out.ok) throw new Error(out.error)
      return json({
        status: out.value.claimed.length ? 'claimed' : 'empty',
        agent: agentName,
        claimed: out.value.claimed,
        errors: out.value.errors,
        next: '处理这些条目后调用 git_watch_ack({repo, number}) 收口，避免重复唤醒。',
      })
    },
  }

  tools.git_watch_status = {
    description: 'Show every watcher with its state, last poll, claim owner and last error.',
    args: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const state = S.readState()
      const rows = Object.values(state.watchers || {}).map((w) => ({
        id: w.id, repo: w.repo, kind: w.kind, enabled: w.enabled !== false,
        observe: w.observe === true, lastPoll: w.lastPoll, lastWake: w.lastWake,
        lastError: w.lastError, lastDeferred: w.lastDeferred,
        claim: S.claimOf(w) ? { agent: w.claim.agent, expiresAt: w.claim.expiresAt } : null,
        itemCount: Object.keys(w.watermarks || {}).length,
      }))
      return json({ stateFile: S.stateFile(), stateWritable: S.stateWritable(), watchers: rows })
    },
  }

  tools.git_watch_ack = {
    description: 'Close one issue/PR: add the ack label, post an optional comment (confirm required), advance the watermark so it will not wake again.',
    args: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'owner/name' },
        number: { type: 'number', description: 'Issue/PR number' },
        kind: { type: 'string', enum: ['issue', 'pr'], description: 'which watcher (default issue)' },
        note: { type: 'string', description: 'Short note recorded in history (never includes tokens).' },
        label: { type: 'string', description: `Ack label (default ${ACK_LABEL}).` },
        comment: { type: 'string', description: 'Optional comment body to post. Requires confirm: true.' },
        confirm: { type: 'boolean', description: 'Required when posting a comment.' },
      },
      required: ['repo', 'number'],
      additionalProperties: false,
    },
    async execute(args) {
      const repo = String(args?.repo || '').trim()
      const number = Number(args?.number)
      if (!isValidRepo(repo) || !Number.isFinite(number)) throw new Error('repo 或 number 不合法')
      const id = watcherId(args?.kind === 'pr' ? 'pr' : 'issue', repo)
      const label = String(args?.label || ACK_LABEL)
      const labeled = await gh.addLabel(repo, number, label)
      if (!labeled.ok) throw new Error(`打标签失败: ${labeled.error}`)
      let commented = false
      if (args?.comment) {
        if (args.confirm !== true) throw new Error('写评论必须显式传 confirm: true（标签已打，评论未发）')
        const posted = await gh.addComment(repo, number, `${args.comment}\n\n<!-- magpie-git:ack -->`)
        if (!posted.ok) throw new Error(`评论失败: ${posted.error}`)
        commented = true
      }
      const issue = await gh.getIssue(repo, number)
      if (!issue.ok) throw new Error(`标签已打，但复核 #${number} 失败: ${issue.error}`)
      const cursor = W.issueCursor(issue.value)
      if (!cursor) throw new Error(`标签已打，但读不到 #${number} 的 updated_at`)
      const result = await S.withState((state) => {
        const watcher = state.watchers[id]
        if (!watcher) return { missing: true }
        const key = watcher.kind === 'pr' ? `pr:${number}` : String(number)
        watcher.watermarks[key] = {
          ...(watcher.watermarks[key] || {}), cursor,
          commentCursor: new Date().toISOString(), handledAt: new Date().toISOString(),
          note: args?.note ? String(args.note).slice(0, 200) : undefined,
        }
        if (watcher.claim) watcher.claim = null
        watcher.history = W.pushHistory(watcher.history, { at: new Date().toISOString(), ack: number, label, commented })
      })
      if (!result.ok) throw new Error(result.error)
      if (result.value.missing) throw new Error(`没有 watcher ${id}，但标签已打：${label}`)
      return json({ status: 'acked', repo, number, label, commented, note: args?.note || null })
    },
  }

  tools.git_pr_watch = {
    description: 'Register a PR watcher (alias of git_watch_start with kind=pr).',
    args: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'owner/name' },
        numbers: { type: 'array', items: { type: 'number' }, description: 'Pin specific PR numbers.' },
        goal: { type: 'string', description: 'Goal for the polling agent.' },
      },
      required: ['repo'],
      additionalProperties: false,
    },
    async execute(args) {
      return tools.git_watch_start.execute({ ...args, kind: 'pr' })
    },
  }

  tools.git_release_guard = {
    description: 'Check whether a repo release is aligned: newest git tag, latest GitHub Release and (optionally) npm version must agree.',
    args: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'owner/name' },
        packageName: { type: 'string', description: 'npm package to compare (needs npm on PATH).' },
        branch: { type: 'string', description: 'Branch to inspect (default: repo default branch).' },
      },
      required: ['repo'],
      additionalProperties: false,
    },
    async execute(args) {
      const repo = String(args?.repo || '').trim()
      if (!isValidRepo(repo)) throw new Error('repo 要写成 owner/name')
      const info = await gh.getRepo(repo)
      if (!info.ok) throw new Error(`读不到仓库 ${repo}: ${info.error}`)
      const branch = String(args?.branch || info.value?.default_branch || 'main')
      const head = await gh.headCommit(repo, branch)
      const tag = await gh.latestTag(repo)
      const release = await gh.latestRelease(repo)
      let npmVersion = null
      if (args?.packageName) {
        const res = await gh.runCommand('npm', ['view', String(args.packageName), 'version'], { timeoutMs: 30_000 })
        if (res.code === 0) npmVersion = String(res.stdout || '').trim()
      }
      const report = releaseChecklist({
        repo, branch,
        headSha: head.ok ? head.value?.sha : null,
        headMessage: head.ok ? head.value?.commit?.message : null,
        latestTag: tag.ok ? tag.value : null,
        releaseTag: release.ok ? release.value?.tag_name ?? null : null,
        npmVersion, packageName: args?.packageName ? String(args.packageName) : null,
      })
      return json({ report, text: renderReleaseChecklist(report) })
    },
  }

  tools.git_diagnose = {
    description: 'Health check: gh CLI, login, token scopes, state file writability, watcher count and last errors.',
    args: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const health = await gh.runGh(['--version'], { timeoutMs: 15_000 })
      const login = await gh.getLogin()
      const scopesRes = await gh.runGh(['api', '-i', 'user'], { timeoutMs: 20_000 })
      let scopes = []
      if (scopesRes.code === 0) {
        const line = String(scopesRes.stdout || '').split('\n').find((row) => row.toLowerCase().startsWith('x-oauth-scopes:'))
        scopes = line ? line.slice('x-oauth-scopes:'.length).trim().split(',').map((s) => s.trim()).filter(Boolean) : []
      }
      const state = S.readState()
      return json({
        plugin: 'magpie-git', version: '0.1.0',
        gh: health.code === 0 ? String(health.stdout || '').split('\n')[0].slice(0, 80) : shortText(health.stderr || health.stdout),
        login: login || null, scopes,
        stateDir: S.stateDir(), stateWritable: S.stateWritable(), stateFile: S.stateFile(), mtime: S.stateMtime(),
        watchers: Object.keys(state.watchers || {}).length,
        errors: Object.values(state.watchers || {}).filter((w) => w.lastError).map((w) => ({ id: w.id, error: w.lastError })),
      })
    },
  }

  return tools
}
