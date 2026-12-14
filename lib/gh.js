/**
 * GitHub access through the `gh` CLI.
 *
 * Why the CLI instead of a raw token: `gh` already stores the credential
 * (keyring on Windows), already honours `HTTPS_PROXY`, and never needs the
 * token to be read into this process. Every result is redacted before it can
 * reach the model or the state file.
 */

import { spawn } from 'node:child_process'
import { redact } from './redact.js'

/** Low-level process execution with a hard timeout and captured streams. */
export function runCommand(file, args, options = {}) {
  const { input, timeoutMs = 30_000, env = process.env } = options
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(file, args, { env, windowsHide: true, shell: false })
    } catch (error) {
      resolve({ code: 'spawn-error', stdout: '', stderr: String(error?.message || error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      resolve({ code: 'timeout', stdout, stderr })
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: 'spawn-error', stdout, stderr: String(error?.message || error) })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: code === null ? 0 : code, stdout, stderr })
    })
    if (input !== undefined) child.stdin.write(input)
    child.stdin.end()
  })
}

/** Low-level `gh` execution with a hard timeout and captured streams. */
export function runGh(args, options = {}) {
  if (process.env.MAGPIE_GIT_OFFLINE === '1') {
    return Promise.resolve({ code: 1, stdout: '', stderr: 'magpie-git: offline mode' })
  }
  return runCommand('gh', args, options)
}

/** Run one `gh api` call and parse JSON. */
export async function ghJson(args, options = {}) {
  const res = await runGh(['api', ...args], options)
  if (res.code !== 0) {
    return { ok: false, error: redact(res.stderr || res.stdout || `gh exited ${res.code}`).slice(0, 300) }
  }
  try {
    return { ok: true, value: JSON.parse(res.stdout || 'null') }
  } catch {
    return { ok: false, error: 'gh 返回不是合法 JSON（可能被代理或网络中间层干扰）' }
  }
}

/** Write request: method + path + JSON body via stdin (`--input -`). */
export async function ghWrite(method, path, body, options = {}) {
  const args = ['-X', method, path, '--header', 'Accept: application/vnd.github+json', '--input', '-']
  const res = await runGh(['api', ...args], { ...options, input: body === undefined ? '' : JSON.stringify(body) })
  if (res.code !== 0) {
    return { ok: false, error: redact(res.stderr || res.stdout || `gh exited ${res.code}`).slice(0, 300) }
  }
  const text = res.stdout.trim()
  if (!text) return { ok: true, value: null }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: true, value: text }
  }
}

/** The authenticated login, cached for five minutes. */
let loginCache = { at: 0, value: '' }
export async function getLogin() {
  if (loginCache.value && Date.now() - loginCache.at < 300_000) return loginCache.value
  const res = await runGh(['api', 'user', '--jq', '.login'], { timeoutMs: 20_000 })
  const login = res.code === 0 ? String(res.stdout || '').trim() : ''
  if (login) loginCache = { at: Date.now(), value: login }
  return login
}

/** Repository metadata, or an error describing why it is not readable. */
export async function getRepo(repo) {
  return ghJson([`repos/${repo}`])
}

/** Open issues and PRs, newest first. Pull requests are tagged `pull_request`. */
export async function listIssues(repo, { state = 'open', perPage = 50 } = {}) {
  const query = `state=${encodeURIComponent(state)}&sort=updated&direction=desc&per_page=${perPage}`
  const result = await ghJson([`repos/${repo}/issues?${query}`])
  if (!result.ok) return result
  return { ok: true, value: Array.isArray(result.value) ? result.value : [] }
}

/** One issue or PR by number. */
export async function getIssue(repo, number) {
  return ghJson([`repos/${repo}/issues/${number}`])
}

/** The newest comments of an issue (ascending content, newest first in time). */
export async function listIssueComments(repo, number, perPage = 3) {
  const result = await ghJson([`repos/${repo}/issues/${number}/comments?sort=created&direction=desc&per_page=${perPage}`])
  if (!result.ok) return result
  return { ok: true, value: Array.isArray(result.value) ? result.value : [] }
}

/** Append labels (POST keeps existing ones). */
export async function addLabel(repo, number, label) {
  return ghWrite('POST', `repos/${repo}/issues/${number}/labels`, { labels: [label] })
}

/** Remove one label; a missing label is treated as success by GitHub. */
export async function removeLabel(repo, number, label) {
  return ghWrite('DELETE', `repos/${repo}/issues/${number}/labels/${encodeURIComponent(label)}`)
}

/** Post a comment body. */
export async function addComment(repo, number, body) {
  return ghWrite('POST', `repos/${repo}/issues/${number}/comments`, { body })
}

/** Open pull requests, newest first. */
export async function listOpenPulls(repo) {
  const result = await ghJson([`repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=50`])
  if (!result.ok) return result
  return { ok: true, value: Array.isArray(result.value) ? result.value : [] }
}

/** One pull request. */
export async function getPull(repo, number) {
  return ghJson([`repos/${repo}/pulls/${number}`])
}

/** Review comments on a PR. */
export async function listPullComments(repo, number, perPage = 10) {
  const result = await ghJson([`repos/${repo}/pulls/${number}/comments?sort=created&direction=desc&per_page=${perPage}`])
  if (!result.ok) return result
  return { ok: true, value: Array.isArray(result.value) ? result.value : [] }
}

/** Reviews on a PR. */
export async function listPullReviews(repo, number, perPage = 10) {
  const result = await ghJson([`repos/${repo}/pulls/${number}/reviews?per_page=${perPage}`])
  if (!result.ok) return result
  return { ok: true, value: Array.isArray(result.value) ? result.value : [] }
}

/** Commits on a PR, newest first. */
export async function listPullCommits(repo, number, perPage = 10) {
  const result = await ghJson([`repos/${repo}/pulls/${number}/commits?per_page=${perPage}`])
  if (!result.ok) return result
  return { ok: true, value: Array.isArray(result.value) ? result.value : [] }
}

/** The head commit of a branch (default branch when omitted). */
export async function headCommit(repo, branch) {
  const ref = branch ? encodeURIComponent(branch) : ''
  return ghJson([`repos/${repo}/commits/${ref}`])
}

/** The newest tag name, or null. */
export async function latestTag(repo) {
  const result = await ghJson([`repos/${repo}/tags?per_page=1`])
  if (!result.ok) return result
  const tag = Array.isArray(result.value) && result.value[0]?.name
  return { ok: true, value: tag || null }
}

/** The newest release, or null when the repo has none. */
export async function latestRelease(repo) {
  const res = await runGh(['api', `repos/${repo}/releases/latest`], { timeoutMs: 20_000 })
  if (res.code !== 0) {
    if (/Not Found|404/i.test(res.stderr)) return { ok: true, value: null }
    return { ok: false, error: redact(res.stderr || res.stdout).slice(0, 300) }
  }
  try {
    return { ok: true, value: JSON.parse(res.stdout || 'null') }
  } catch {
    return { ok: false, error: 'gh 返回不是合法 JSON' }
  }
}
