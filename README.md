# magpie-git

让所有 magpie agent 共用的 GitHub 工具插件：监听 issue/PR 新动态、原子认领、ack 收口、发布对齐检查、健康诊断。

## 为什么不是 dsh-github

dsh-github 是 DSH bundle，靠 `ctx.agents.followup` 推送唤醒、`ctx.schedule` 自动开新会话。magpie 工具插件没有这些宿主能力，所以 magpie-git 采用**纯拉取模型**：

- 插件只负责检测 + 去重 + 认领 + 收口；
- 由调用 `git_poll` 的 agent 决定怎么干活；
- 不启动后台进程、不重启/干预 magpie 宿主。

## 多 agent 如何不重复干活

1. **全局共享 watcher**，按 `kind:repo` 键控，不按会话。一个仓库一条守，所有 agent 看到同一份状态。
2. **全局水位线**：每条 issue/PR 的 `updated_at`（或 PR 游标）只算"新"一次。
3. **原子认领**：`git_poll` 在跨进程文件锁内 read-modify-write，给认领的条目打 15 分钟租约；两个 agent 同时 poll 不会拿到同一条。
4. **ack 收口**：`git_watch_ack` 打 `magpie-git:done` 标签 + 推进水位 + 清租约，条目不再回来。
5. **状态文件**：`~/.config/magpie/magpie-git/watchers.json`（`MAGPIE_GIT_STATE` 可覆盖），原子写 + `.bak` + O_EXCL 锁。

## 工具

| 工具 | 作用 |
|---|---|
| `git_watch_start` | 注册全局 issue/PR watcher（共享） |
| `git_watch_stop` | 删除 watcher |
| `git_poll` | 拉取并原子认领新条目，返回 prompt/goal，交给 agent 执行 |
| `git_watch_status` | 查看所有 watcher、认领者、错误 |
| `git_watch_ack` | 打 ack 标签 + 可选评论 + 推进水位收口 |
| `git_pr_watch` | `git_watch_start` 的 PR 别名 |
| `git_release_guard` | tag / GitHub Release / npm 版本四方对齐检查 |
| `git_diagnose` | gh CLI、登录、token scopes、状态目录健康检查 |

## 凭据

走本机 `gh` CLI 已登录凭据（不读 token 到插件内存）。所有流向模型的文本都会经 `lib/redact.js` 脱敏。

## 典型用法

```
agent A: git_watch_start({repo:"owner/name", goal:"看新 issue"})
agent A: git_poll({agent:"A"})            # A 认领 #1
agent B: git_poll({agent:"B"})            # B 拿到别的条目或空
agent A: 处理完 → git_watch_ack({repo, number:1, note:"已修"})
```

安装：`magpie plugin add github:nircikt/magpie-git#<sha>`
