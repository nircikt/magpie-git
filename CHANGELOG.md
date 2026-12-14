# Changelog

## 0.1.0

- 初始版本：从 dsh-github 迁移核心检测/过滤/水位/PR 游标/release 对齐逻辑，改造为纯拉取式 magpie 工具插件。
- 8 个工具：git_watch_start/stop/status/poll/ack、git_pr_watch、git_release_guard、git_diagnose。
- 全局共享 watcher + 跨进程 O_EXCL 文件锁 + 15 分钟租约认领，多 agent 不重复领任务。
- 凭据复用本机 gh CLI；所有输出经 redact。
