/**
 * magpie-git — GitHub watch/release tools for magpie agents.
 *
 * Design (pure pull model, multi-agent safe):
 *   - shared global state in ~/.config/magpie/magpie-git/watchers.json
 *   - watchers keyed by kind:repo (NOT per agent), so a fresh item is delivered
 *     to exactly one agent across the whole install
 *   - atomic claim with lease on `git_poll`; `git_watch_ack` closes the loop
 *   - magpie tool plugins have no ctx.agents/ctx.schedule: detection and
 *     dispatch are pull-based, the calling agent decides what to do next
 *   - every string reaching the model is redacted (lib/redact.js)
 */

import { createRequire } from 'node:module'
import { createTools } from './lib/tools.mjs'

const require = createRequire(import.meta.url)

export const MagpieGit = async (input = {}, options = {}) => {
  const fetcher = typeof options?.fetch === 'function' ? options.fetch : globalThis.fetch
  const directory = String(input?.directory || options?.directory || '')
  const tools = createTools({ fetcher, directory, options })
  return {
    tool: tools,
    _internal: { plugin: 'magpie-git', version: '0.1.0' },
  }
}
