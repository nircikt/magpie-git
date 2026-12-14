/**
 * dsh-GitHub — pure decision logic.
 *
 * Everything here is host-free: filtering, watermarks, cooldown, quota,
 * active-hours parsing, wake eligibility and message rendering. `lib/index.js`
 * only wires timers and the gh CLI around these functions, so the rules can be
 * pinned by unit tests without a live session or network.
 */

export const DEFAULTS = Object.freeze({
  intervalSec: 300,
  cooldownMs: 180_000,
  maxWakesPerHour: 6,
  sessionWakesPerHour: 12,
  batchLimit: 5,
})

/** Bots that are useful to surface even when `skipBots` is on. */
export const TRUSTED_BOT_DEFAULTS = Object.freeze(['dependabot[bot]', 'renovate[bot]'])

const BOT_LOGIN = /\[bot\]$/i

/** Normalize a partial filters object into the complete shape stored on a watcher. */
export function normalizeFilters(input = {}) {
  const src = input && typeof input === 'object' ? input : {}
  const list = (value) =>
    Array.isArray(value)
      ? value.map((item) => String(item).trim()).filter(Boolean)
      : []
  return {
    labels: list(src.labels),
    ignoreLabels: list(src.ignoreLabels),
    trustedBots: list(src.trustedBots).length ? list(src.trustedBots) : [...TRUSTED_BOT_DEFAULTS],
    skipClosed: src.skipClosed !== false,
    skipBots: src.skipBots !== false,
    skipDrafts: src.skipDrafts !== false,
    onlyNewComments: src.onlyNewComments === true,
    onlyAssigned: src.onlyAssigned === true,
    assignee: src.assignee == null ? null : String(src.assignee),
  }
}

/** The login of an issue/PR author, or an empty string. */
export function loginOf(item) {
  return String(item?.user?.login ?? item?.author?.login ?? '')
}

/** Whether a login belongs to a bot account. */
export function isBotLogin(login) {
  return BOT_LOGIN.test(String(login || '')) || /^dependabot/i.test(String(login || ''))
}

/** Whether this item is allowed to pass the filters. Returns null or a reason. */
export function filterReason(item, filters) {
  const f = filters || normalizeFilters()
  if (!item || typeof item !== 'object') return '无效条目'
  if (f.skipClosed && String(item.state || '').toLowerCase() === 'closed') return '已关闭'
  if (f.skipDrafts && item.draft === true) return '草稿'
  if (f.skipBots) {
    const login = loginOf(item)
    const trusted = f.trustedBots.some((bot) => bot.toLowerCase() === login.toLowerCase())
    if (isBotLogin(login) && !trusted) return '机器人'
  }
  const names = Array.isArray(item.labels)
    ? item.labels.map((label) => String(label?.name ?? label).toLowerCase())
    : []
  if (f.labels.length > 0) {
    const wanted = f.labels.map((label) => label.toLowerCase())
    if (!names.some((name) => wanted.includes(name))) return '未命中标签'
  }
  if (f.ignoreLabels.length > 0) {
    const ignored = f.ignoreLabels.map((label) => label.toLowerCase())
    if (names.some((name) => ignored.includes(name))) return '命中忽略标签'
  }
  if (f.onlyAssigned) {
    const assignees = Array.isArray(item.assignees)
      ? item.assignees.map((user) => String(user?.login ?? user))
      : []
    const wanted = String(f.assignee || '').toLowerCase()
    if (wanted) {
      if (!assignees.some((login) => login.toLowerCase() === wanted)) return '未指派给指定人'
    } else if (assignees.length === 0) {
      return '未指派'
    }
  }
  return null
}

/**
 * The freshness cursor of an issue item. GitHub's `updated_at` moves for every
 * comment, label change and reopen, which is exactly the event surface we want.
 */
export function issueCursor(item) {
  return String(item?.updated_at ?? item?.updatedAt ?? '')
}

/** Compare two ISO timestamps; missing values sort first. */
export function isNewerCursor(candidate, previous) {
  if (!previous) return true
  if (!candidate) return false
  return candidate > previous
}

/** Parse `"09:00-12:00,14:00-23:00"` / `"22:00-02:00;09:00-10:00"` into ranges. */
export function parseActiveHours(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  const ranges = []
  for (const part of raw.split(/[,;，；]/)) {
    const match = /^(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})$/.exec(part.trim())
    if (!match) continue
    const start = Number(match[1]) * 60 + Number(match[2])
    const end = Number(match[3]) * 60 + Number(match[4])
    if (start > 23 * 60 + 59 || end > 24 * 60) continue
    ranges.push({ start, end })
  }
  return ranges.length > 0 ? ranges : null
}

/** Whether `when` falls inside any active-hours range; null means always. */
export function inActiveHours(ranges, when = new Date()) {
  if (!ranges || ranges.length === 0) return true
  const minutes = when.getHours() * 60 + when.getMinutes()
  for (const range of ranges) {
    if (range.start === range.end) return true
    if (range.start < range.end) {
      if (minutes >= range.start && minutes < range.end) return true
    } else if (minutes >= range.start || minutes < range.end) {
      return true
    }
  }
  return false
}

/** Human-readable reason for a deferred wake, or null when the batch should go out. */
export function decideWake({ watcher, fresh, now = new Date(), sessionIdle = true, watcherWakesThisHour = 0, sessionWakesThisHour = 0 }) {
  const list = Array.isArray(fresh) ? fresh : []
  if (!watcher || watcher.enabled === false) return { ok: false, reason: '已暂停' }
  if (list.length === 0) return { ok: false, reason: '没有新动态' }
  if (watcher.observe === true) {
    return { ok: true, observe: true, batch: splitBatch(list, watcher.batchLimit) }
  }
  if (!sessionIdle) return { ok: false, busy: true, reason: '会话正忙（等它空闲，这轮自动顺延）' }
  if (!inActiveHours(watcher.activeHoursRanges, now)) return { ok: false, reason: '时段外' }
  if (Number(watcherWakesThisHour) >= Number(watcher.maxWakesPerHour ?? DEFAULTS.maxWakesPerHour)) {
    return { ok: false, reason: '单守每小时上限' }
  }
  if (Number(sessionWakesThisHour) >= DEFAULTS.sessionWakesPerHour) {
    return { ok: false, reason: '会话每小时上限' }
  }
  const cooled = list.filter((item) => !isCooling(watcher, item.number, now))
  if (cooled.length === 0) return { ok: false, reason: '冷却期' }
  return { ok: true, batch: splitBatch(cooled, watcher.batchLimit) }
}

/** Whether this item was handled recently enough to stay quiet. */
export function isCooling(watcher, number, now = Date.now()) {
  const at = Number(watcher?.lastWakeByNumber?.[String(number)] ?? 0)
  const cooldown = Number(watcher?.cooldownMs ?? DEFAULTS.cooldownMs)
  return Number.isFinite(at) && at > 0 && now - at < cooldown
}

/** Record a wake for one item (cooldown bookkeeping). Returns a new map. */
export function markWoken(map, number, at = Date.now()) {
  const next = { ...(map || {}) }
  next[String(number)] = at
  return next
}

/** Split a list into one batch of at most `limit` items. */
export function splitBatch(items, limit) {
  const list = Array.isArray(items) ? items : []
  const size = Math.max(1, Number(limit) || DEFAULTS.batchLimit)
  return list.slice(0, size)
}

/** Count items whose last wake attempt failed, per reason. */
export function countReasons(log) {
  const out = {}
  for (const row of Array.isArray(log) ? log : []) {
    const key = String(row?.reason || '未知')
    out[key] = (out[key] || 0) + 1
  }
  return out
}

/** Keep only the most recent `max` filter-log rows. */
export function pushFiltered(log, record, max = 5) {
  const next = Array.isArray(log) ? [...log] : []
  next.push({ at: new Date().toISOString(), ...record })
  return next.length > max ? next.slice(next.length - max) : next
}

/** Keep only the most recent `max` history rows. */
export function pushHistory(history, record, max = 20) {
  const next = Array.isArray(history) ? [...history] : []
  next.push(record)
  return next.length > max ? next.slice(next.length - max) : next
}

/** Rough "3 分钟前" text for status output. */
export function ageText(iso, now = Date.now()) {
  if (!iso) return '从未'
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return '未知'
  const seconds = Math.max(0, Math.floor((now - at) / 1000))
  if (seconds < 60) return `${seconds} 秒前`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

/** The canonical wake-up line, shared by the tool and every test. */
export function renderWakeText({ repo, items, goal = '', isolated = false, workdir = '', longTaskHint = true }) {
  const list = Array.isArray(items) ? items : []
  const lines = []
  lines.push(`【dsh-GitHub】${repo} 有 ${list.length} 条新动态`)
  if (goal) lines.push(`目标：${goal}`)
  lines.push('条目：')
  for (const item of list) {
    const labels = Array.isArray(item.labels) && item.labels.length > 0
      ? `（标签: ${item.labels.map((label) => label?.name ?? label).join(', ')}）`
      : ''
    lines.push(`#${item.number} ${item.title || ''}${labels}`)
    if (item.html_url) lines.push(item.html_url)
  }
  if (isolated) lines.push(`隔离工作区：${workdir || '（未指定 workdir，无法隔离）'}`)
  if (longTaskHint) {
    lines.push('长任务提示：预计超过 30 分钟的任务，先建 Windows 计划任务（schtasks）再动手，不要占着当前会话跑。')
  }
  lines.push('处理完调用 github_watch_ack({ repo, number, note }) 收口，同一条不会反复叫醒。')
  return lines.join('\n')
}

/** Parse the PR watermark `p1:<commentId>:<reviewId>:<headSha>`. */
export function parsePrCursor(text) {
  const match = /^p1:(\d+):(\d+):([0-9a-f]{0,40})$/i.exec(String(text ?? ''))
  if (!match) return { commentId: 0, reviewId: 0, headSha: '' }
  return { commentId: Number(match[1]) || 0, reviewId: Number(match[2]) || 0, headSha: match[3] || '' }
}

/** Compose the PR watermark. */
export function prCursor({ commentId = 0, reviewId = 0, headSha = '' } = {}) {
  return `p1:${Number(commentId) || 0}:${Number(reviewId) || 0}:${String(headSha || '')}`
}

/**
 * New comments since a watermark, ignoring our own comments (self-echo).
 * Returns comments in ascending id order; `comments` may arrive unordered.
 */
export function pickNewComments(comments, watermark, selfLogin, limit = 3) {
  const parsed = typeof watermark === 'string' ? parsePrCursor(watermark) : parsePrCursor(watermark?.cursor)
  const me = String(selfLogin || '').toLowerCase()
  return (Array.isArray(comments) ? comments : [])
    .filter((comment) => {
      const login = String(comment?.user?.login ?? comment?.author?.login ?? '').toLowerCase()
      if (me && login === me) return false
      return Number(comment?.id ?? 0) > parsed.commentId
    })
    .sort((a, b) => Number(a.id) - Number(b.id))
    .slice(0, limit)
}

/** New reviews since a watermark (own reviews ignored). */
export function pickNewReviews(reviews, watermark, selfLogin, limit = 3) {
  const parsed = typeof watermark === 'string' ? parsePrCursor(watermark) : parsePrCursor(watermark?.cursor)
  const me = String(selfLogin || '').toLowerCase()
  return (Array.isArray(reviews) ? reviews : [])
    .filter((review) => {
      const login = String(review?.user?.login ?? '').toLowerCase()
      if (me && login === me) return false
      return Number(review?.id ?? 0) > parsed.reviewId
    })
    .sort((a, b) => Number(a.id) - Number(b.id))
    .slice(0, limit)
}

/** Whether the latest commit on a PR is authored by someone else. */
export function foreignCommit(commit, selfLogin) {
  const login = String(commit?.author?.login ?? commit?.commit?.author?.name ?? '').toLowerCase()
  return login !== '' && login !== String(selfLogin || '').toLowerCase()
}

/** Render the PR-side wake-up line. */
export function renderPrWakeText({ repo, number, title, goal = '', comments = [], reviews = [], newCommit = false }) {
  const lines = []
  const count = comments.length + reviews.length + (newCommit ? 1 : 0)
  lines.push(`【dsh-GitHub PR】${repo}#${number} 有 ${count} 条新回应`)
  if (title) lines.push(`标题：${title}`)
  if (goal) lines.push(`目标：${goal}`)
  for (const comment of comments) {
    lines.push(`评论 @${comment.user?.login ?? '?'}：${String(comment.body ?? '').replace(/\s+/g, ' ').slice(0, 120)}`)
  }
  for (const review of reviews) {
    const state = review.state ? `[${review.state}] ` : ''
    lines.push(`Review ${state}@${review.user?.login ?? '?'}：${String(review.body ?? '').replace(/\s+/g, ' ').slice(0, 120)}`)
  }
  if (newCommit) lines.push('分支有新 commit（不是你推的）。')
  lines.push('处理完调用 github_watch_ack({ repo, number, note }) 收口。')
  return lines.join('\n')
}

/**
 * Auto-session mode: render the one-shot `new` conversation task.
 * The host creates a brand-new conversation per delivery and runs the prompt
 * autonomously — no live/idle source session required. The prompt carries the
 * issue identity ("what bug / what repo") plus the operator's goal chain.
 */
export function renderAutoTasks({ repo, items, goal = '', goalChain = '' }) {
  const list = Array.isArray(items) ? items : []
  const zone = 'Asia/Shanghai'
  return list.map((item, index) => {
    const number = item.number
    const title = String(item.title || '').replace(/\s+/g, ' ').slice(0, 90)
    const isPr = item.kind === 'pr'
    const kindLabel = isPr ? 'PR' : 'issue'
    const name = `${isPr ? '处理 PR' : '修'} ${repo.split('/')[1] || repo} #${number}`.slice(0, 120)
    const lines = [
      `【GitHub ${kindLabel} 自动处理】${repo}#${number} ${title}`,
      `链接：${item.html_url || `https://github.com/${repo}/${isPr ? 'pull' : 'issues'}/${number}`}`,
    ]
    if (!isPr && item.body) lines.push(`正文：${String(item.body).replace(/\s+/g, ' ').slice(0, 600)}`)
    if (isPr) {
      // PR 新回应：把评论 / review / 外来 commit 原文带进新对话，让它知道要处理什么。
      for (const comment of (Array.isArray(item.comments) ? item.comments : [])) {
        lines.push(`评论 @${comment.user?.login ?? '?'}：${String(comment.body ?? '').replace(/\s+/g, ' ').slice(0, 300)}`)
      }
      for (const review of (Array.isArray(item.reviews) ? item.reviews : [])) {
        const state = review.state ? `[${review.state}] ` : ''
        lines.push(`Review ${state}@${review.user?.login ?? '?'}：${String(review.body ?? '').replace(/\s+/g, ' ').slice(0, 300)}`)
      }
      if (item.newCommit) lines.push('分支有新 commit（不是你推的）。')
    }
    if (goal) lines.push(`目标：${goal}`)
    const chain = goalChain || [
      isPr
        ? '按设定目标自动处理：判断 PR 要解决的问题是否成立 → 修复 → 跑单测+E2E → 推送 GitHub → 更新 magpie → 回复 PR 结论。'
        : '按设定目标自动处理：判断 bug 是否成立 → 修复 → 跑单测+E2E → 推送 GitHub → 更新 magpie → 回复 issue 结论。',
      '全程自主执行，不要中途停下来问我；完成后调用 github_watch_ack({ repo, number, note }) 收口。',
    ].join('\n')
    lines.push(chain)
    // 一次性任务：DAILY COUNT=1。DTSTART 标 TZID=Asia/Shanghai，墙钟必须用 UTC+8：
    // 把 instant +8h 再取 toISOString 的日期/时分。否则直接拿 UTC 时分贴 Shanghai 标签
    // 会落在 8 小时前，宿主以 not_future 拒绝，自动会话永远开不出（历史 bug）。
    // +2min 缓冲保证严格在未来并避开当前分钟截断；按 index 错开分钟，避免多条动态
    // DTSTART 同分钟被宿主最小投递间隔合并/丢弃。
    const stamp = new Date(Date.now() + 120_000 + index * 60_000 + 8 * 3_600_000)
    const ymd = stamp.toISOString().slice(0, 10).replace(/-/g, '')
    const hm = stamp.toISOString().slice(11, 16).replace(':', '')
    const rrule = `DTSTART;TZID=${zone}:${ymd}T${hm}00\nRRULE:FREQ=DAILY;COUNT=1`
    return { title: name, prompt: lines.join('\n'), rrule, target: 'new', number }
  })
}

/** Short Windows-toast text: which bug/PR, which plugin/repo. */
export function renderToastText({ repo, items }) {
  const first = Array.isArray(items) ? items[0] : null
  if (!first) return ''
  const plugin = repo.split('/')[1] || repo
  const kindLabel = first.kind === 'pr' ? 'PR' : 'issue'
  const head = `GitHub ${kindLabel} · ${plugin} #${first.number}`
  const body = String(first.title || '').replace(/\s+/g, ' ').slice(0, 90)
  return `${head}\n${body}`
}

/** Top-level status lines shared by the tool output and the HTTP route. */
export function formatStatus(watchers, now = Date.now()) {
  const rows = Object.values(watchers || {})
  if (rows.length === 0) return '当前没有任何守。用 github_watch_start({ repo: "owner/name" }) 开始。'
  const lines = [`共 ${rows.length} 条守：`]
  for (const watcher of rows) {
    const state = watcher.enabled === false ? '已暂停' : watcher.observe ? '只观察' : '运行中'
    const when = watcher.lastWake ? `上次唤醒 ${ageText(watcher.lastWake, now)}` : '尚未唤醒'
    const err = watcher.lastError ? `；错误：${watcher.lastError}` : ''
    const kind = watcher.kind === 'pr' ? 'PR' : 'issue'
    lines.push(`- [${kind}] ${watcher.repo}（${state}）${when}${err}`)
  }
  return lines.join('\n')
}
