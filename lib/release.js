/**
 * Release guard — the "four things ship together" check.
 *
 * A release is considered aligned when the newest git tag, the GitHub Release
 * tag and (when an npm package is named) the published npm version all agree.
 * This is pure logic; `lib/index.js` feeds it the live values and prints the
 * checklist for the session to act on.
 */

/** Strip a leading `v` so `v1.2.3` and `1.2.3` compare equal. */
export function normalizeVersion(text) {
  return String(text ?? '').trim().replace(/^v/i, '')
}

/**
 * Build the alignment report.
 *
 * @param {object} input
 * @param {string} input.repo            `owner/name`
 * @param {string} input.branch          checked branch (usually the default)
 * @param {string} input.headSha         head commit of that branch
 * @param {string} input.headMessage     head commit subject
 * @param {string|null} input.latestTag  newest tag in the repository
 * @param {string|null} input.releaseTag tag of the latest GitHub Release
 * @param {string|null} input.npmVersion published npm version, when checked
 * @param {string} [input.packageName]   npm package name, when checked
 */
export function releaseChecklist(input) {
  const repo = String(input?.repo || '')
  const tag = input?.latestTag ?? null
  const releaseTag = input?.releaseTag ?? null
  const npm = input?.npmVersion ?? null
  const checks = []
  checks.push({
    key: 'tag',
    label: '最新 git tag',
    value: tag,
    ok: Boolean(tag),
    hint: tag ? null : '还没有 tag：发布后要 tag 并推送（只推新建的那一个）',
  })
  checks.push({
    key: 'release',
    label: '最新 GitHub Release',
    value: releaseTag,
    ok: Boolean(releaseTag) && (!tag || normalizeVersion(releaseTag) === normalizeVersion(tag)),
    hint: !releaseTag
      ? '没有 Release：只推 tag 不建 Release，仓库右栏的 Latest 会继续停在上一版'
      : tag && normalizeVersion(releaseTag) !== normalizeVersion(tag)
        ? `Release tag ${releaseTag} 与最新 tag ${tag} 不一致`
        : null,
  })
  if (input?.packageName) {
    checks.push({
      key: 'npm',
      label: `npm ${input.packageName}`,
      value: npm,
      ok: Boolean(npm) && (!tag || normalizeVersion(npm) === normalizeVersion(tag)),
      hint: !npm
        ? 'npm 上没有可用版本：不发 npm，dsh plugin add 永远装到旧版本'
        : tag && normalizeVersion(npm) !== normalizeVersion(tag)
          ? `npm ${npm} 与最新 tag ${tag} 不一致`
          : null,
    })
  }
  const aligned = checks.every((check) => check.ok)
  return {
    repo,
    branch: input?.branch ?? null,
    headSha: input?.headSha ?? null,
    headMessage: input?.headMessage ?? null,
    checks,
    aligned,
    missing: checks.filter((check) => !check.ok).map((check) => check.key),
  }
}

/** Render the checklist for the model / the user. */
export function renderReleaseChecklist(report) {
  const lines = []
  lines.push(`【dsh-GitHub 发布检查】${report.repo}${report.branch ? ` @ ${report.branch}` : ''}`)
  if (report.headSha) {
    lines.push(`head：${String(report.headSha).slice(0, 12)} ${String(report.headMessage || '').replace(/\s+/g, ' ').slice(0, 80)}`)
  }
  for (const check of report.checks) {
    lines.push(`${check.ok ? 'OK' : '缺'}  ${check.label}：${check.value ?? '（无）'}${check.hint ? ` —— ${check.hint}` : ''}`)
  }
  if (!report.checks.some((check) => check.key === 'npm')) {
    lines.push('（未指定 packageName：npm 版本未检查）')
  }
  lines.push(report.aligned
    ? '结论：检查的版本项已对齐。'
    : `结论：还差 ${report.missing.join('、')}。发布后必须确认 tag = Release = npm，缺一项客户就装到旧版本。`)
  return lines.join('\n')
}
