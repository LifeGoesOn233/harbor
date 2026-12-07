# Phase 1 行为基线

这张表按用户行为组织，不按控件数量计数。现有 Playwright 用例可能串联多条行为：若某一断言提前失败，不能把后面的场景算作本轮已验。

| 用户承诺 / 出错会怎样 | 现有观测证据 | 尚不能证明什么 / 下一项 |
|---|---|---|
| 项目切换后仍能继续原终端，不向别的会话输入 | `workbench.spec.ts` 的 `preserves terminal keep-alive` 场景在独立会话里检查终端缓冲、布局和选区 | 额外建立带唯一标记的接收端断言：指定 PTY 收到一次，其他 PTY 没收到；切 Hub 后旧事件不串入 |
| 文件、行区间和 Review 不送错 | `review-delivery-workbench.spec.ts` 从两个真实 PTY 的 stdin 验证拖选/键盘行区间、顶栏与指定目标隔离；首次 paste 拒绝保留批注，重试只收到一份 | 验证粘贴进入 PTY，不代表外部 Agent 已提交或已读 |
| Ctrl+Click 打开一次正确文件，不留下拖选 | `workbench.spec.ts` 的 `deduplicates overlapping OSC 8` 检查打开行号及 `/fs/read` 次数，并在释放后移动指针验证无高亮，再主动拖选作正对照 | 此场景覆盖 Chromium DOM renderer，不代表原生系统焦点行为 |
| 能看到文件、Git 修改和预览结果 | Web 用例读取夹具、检查实际 diff；Quick Open 打开真实的两秒 MP4，检查视频尺寸、播放进度和暂停后 seek | 本地通过不代表 Remote Node 流媒体、其他编码或静态 HTML 已验证 |
| 远端 SSH 读文件、运行命令、转发后确实能访问服务 | `remote-ssh.spec.ts` 经 Docker sshd 浏览不同文件，通过转发端口检查 HTTP 响应正文 | 主动断线、重连再交互与手动停止转发不同，待补 |
| Hub 重启不丢 Node 会话，本地会话则按设计停止 | `remote-node.spec.ts` 重启真实 Hub、沿用数据目录，检查原 session ID、旧输出和重启后输入；混合分屏验证远端文件与 diff | 要排除“新 shell + 旧回放”，可在重启前设不持久化的 shell 变量，重连后读取其随机值 |
| 桌面生产包能连 daemon、操作 PTY、跳回指定会话 | `electron.spec.ts` 运行生产 BrowserWindow、检查 preload 和通知点击 IPC | IPC 不是系统通知弹窗实测；Linux 默认不接桌面显示，不用于原生 IME/合成器验收 |
| 中文组词、默认终端画面可用 | 截图画廊只观测静态关键帧，不证明预编辑或上屏正确 | 单场景区分浏览器合成输入、PTY 实收字节与真机候选窗；不能复现必须如实记录 |

## 首轮实跑（2026-12-07，本地 Linux）

`64219a3` 加当时未提交的工作区改动；重建 debug daemon/CLI 与 Web dist 后串行、无重试。Web **6/6**，Docker SSH **2/2**，Docker Node **2/2**，后台 Electron **1/1**；Playwright 共 **11 passed (46.8s)**，无跳过。此批未运行真实 Agent 或原生输入法，不计入通过。`artifacts/baselines/run-to1e4D/`（本机忽略的产物）保存 build.log、suites.log、revision.txt、status.txt 和 report/index.html。外层临时 zsh 摘要命令在测试结束后误用只读变量 `status` 退出；以上结论取自 Playwright 日志及 `results/.last-run.json`，不是该包装命令的退出码。

### 独立诊断：IME 右边界（不计入上述 11 项）

`tests/e2e/ime-right-edge.spec.ts` 在 Chromium CDP composition、DOM 渲染器、1440×900 / DPR 1 下连续两次复现。94×48 的 PTY，第 93 列开始组词，`.xterm-mount.scrollLeft` 从 0 增至 28 CSS px，上屏后回到 0；前台 PTY 收到的内容恰为 `中文\n`。修前稳定性断言失败，输入未丢失或重复；修后相同场景连续两次通过。未验证系统候选窗。本轮前/中/后三帧及对应几何数据、result.json、trace.zip 在 `artifacts/baselines/run-to1e4D/ime-right-edge/`。独立重跑：`pnpm exec playwright test --project=ime-right-edge --reporter=list --output="$(mktemp -d)"`。

## 基线 MR 的本地复核

提交 `d970af0` 的 Rust 工作区测试 91 项通过，Clippy、前端类型检查与生产构建通过；Web、SSH、Node、Electron、IME 五个项目共 19 项通过（56.4 秒）。这一结果不代表 GitLab CI 状态或原生候选窗验收。

## 重跑与诊断

先 `cargo build -p harbor-daemon -p harbor-cli && pnpm build:web`。分别运行 `pnpm test:e2e`（Web）、`pnpm test:e2e:remote`（Docker SSH）、`pnpm test:e2e:node`（Docker Node）、`pnpm test:e2e:electron`（生产 Electron）。单个测试用 `pnpm exec playwright test --project=node -g 'across Hub restart'` 等标题筛选。普通运行不需要开交互 UI，也不使用真实 Agent 账号。

四项目一起跑时，为本轮分配新的 `--output` 目录和 `PLAYWRIGHT_HTML_OUTPUT_DIR`，以免下次覆盖失败截图、trace 和 HTML 报告。缺 Docker 或浏览器属于环境阻塞，不是通过；依赖共享夹具的用例应注明是否独立重跑过。真实输入法另列实机记录，不用 headless 截图替代。
