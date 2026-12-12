# Phase 1 行为基线

这张表按用户行为组织，不按控件数量计数。现有 Playwright 用例可能串联多条行为：若某一断言提前失败，不能把后面的场景算作本轮已验。

| 用户承诺 / 出错会怎样 | 现有观测证据 | 尚不能证明什么 / 下一项 |
|---|---|---|
| 项目切换后仍能继续原终端，不向别的会话输入 | `layout-and-sessions-workbench.spec.ts` 在独立夹具中检查终端缓冲、布局和选区保持；`daemon-profiles.spec.ts` 校验跨 Hub 异步取消与数据隔离 | 额外建立带唯一标记的接收端断言：指定 PTY 收到一次，其他 PTY 没收到 |
| 文件、行区间和 Review 不送错 | `review-delivery-workbench.spec.ts` 从两个真实 PTY 的 stdin 验证拖选/键盘行区间、顶栏与指定目标隔离；首次 paste 拒绝保留批注，重试只收到一份 | 验证粘贴进入 PTY，不代表外部 Agent 已提交或已读 |
| Ctrl+Click 打开一次正确文件，不留下拖选 | `terminal-and-hooks-workbench.spec.ts` 检查 OSC 8 `Ctrl+Click` 打开行号及 `/fs/read` 次数，并在释放后移动指针验证无高亮，再主动拖选作正对照；`terminal-resize-workbench.spec.ts` 覆盖首次附着探测与防抖 resize | 此场景覆盖 Chromium DOM renderer，不代表原生系统焦点行为 |
| 能看到文件、Git 修改和预览结果 | `preview-and-editor-workbench.spec.ts`、`git-and-todo-workbench.spec.ts`、`git-diff-highlight-workbench.spec.ts` 与 `dist-csp-workbench.spec.ts` 检查结构化 Diff、TODO、Markdown 时序图、Quick Open `clip.mp4` 尺寸/seek 及懒加载错误恢复 | 本地通过不代表 Remote Node 流媒体、其他编码或真机字体全集已验证 |
| 远端 SSH 读文件、运行命令、转发后确实能访问服务 | `remote-ssh.spec.ts` 经 Docker sshd 自动引导 Node、浏览不同文件、恢复控制隧道并校验无输入前缀丢失，同时覆盖 HTTP Node 转发与 CLI `--node ssh` | 真实公网慢链路与 GitHub Actions `musl` runner 实机引导需在 CI/发布环境中另行验证 |
| Hub 重启不丢 Node 会话，本地会话则按设计停止 | `remote-node.spec.ts` 重启真实 Hub、沿用数据目录，检查原 session ID、非持久化 shell 变量随机值、旧输出与重启后输入 | 覆盖本机回环 Node 与受控认证生命周期 |
| 桌面生产包能连 daemon、操作 PTY、跳回指定会话 | `electron.spec.ts` 运行生产 BrowserWindow、检查 preload、`mode === "hub"` / `protocol_version === 4` 探测及通知点击 IPC；`installLinux.test.mjs` 验证 `.desktop` 转义与卸载边界 | IPC 不是系统通知弹窗实测；Linux 默认无头 Ozone 不代替真机物理桌面 IME / 合成器验收 |
| 中文组词、默认终端画面可用 | `ime-right-edge.spec.ts`、`adr0004-wave1-workbench.spec.ts` 与 `capture-ui.spec.ts` 覆盖右边界组词、本机字体探测及截图画廊 | 自动化用例显式标注 `nativeImeTested: false`；重构收官需另补物理桌面 Fcitx 5 IME 实机复核 |

## 首轮实跑（2026-12-07，本地 Linux）

`64219a3` 加当时未提交的工作区改动；重建 debug daemon/CLI 与 Web dist 后串行、无重试。Web **6/6**，Docker SSH **2/2**，Docker Node **2/2**，后台 Electron **1/1**；Playwright 共 **11 passed (46.8s)**，无跳过。此批未运行真实 Agent 或原生输入法，不计入通过。`artifacts/baselines/run-to1e4D/`（本机忽略的产物）保存 build.log、suites.log、revision.txt、status.txt 和 report/index.html。外层临时 zsh 摘要命令在测试结束后误用只读变量 `status` 退出；以上结论取自 Playwright 日志及 `results/.last-run.json`，不是该包装命令的退出码。

### 独立诊断：IME 右边界（不计入上述 11 项）

`tests/e2e/ime-right-edge.spec.ts` 在 Chromium CDP composition、DOM 渲染器、1440×900 / DPR 1 下连续两次复现。94×48 的 PTY，第 93 列开始组词，`.xterm-mount.scrollLeft` 从 0 增至 28 CSS px，上屏后回到 0；前台 PTY 收到的内容恰为 `中文\n`。修前稳定性断言失败，输入未丢失或重复；修后相同场景连续两次通过。未验证系统候选窗。本轮前/中/后三帧及对应几何数据、result.json、trace.zip 在 `artifacts/baselines/run-to1e4D/ime-right-edge/`。独立重跑：`pnpm exec playwright test --project=ime-right-edge --reporter=list --output="$(mktemp -d)"`。

### Linux 原生拼音：X11 虚拟屏幕（2026-12-07）

`298b952` 工作树的生产前端和 Electron 主模块，已有本地 daemon v0.2.0；Electron 45.5.0、GTK 3、Fcitx 5.0.14 Classic UI / Pinyin 5.0.11，Xvfb 1440×900、DPR 1、DOM 渲染、DejaVu Sans Mono 14。两次从独立空 HOME 启动，94×48 PTY 的第 93 列输入 ASCII 键序列 `zhongwen`。没有粘贴、CDP composition 或 `insertText`。

| 实际按键 | 原生窗口和终端观测 | 前台 PTY 的 `readline()` 实收 |
|---|---|---|
| `1`，回车 | 首选“中文”上屏 | [`e4b8ade696870a`，即 `中文\n`](evidence/native-ime-x11/first-choice.json) |
| `2`，`3`，回车 | 第一轮选“中”后仍在组词（`中wen`）；第二轮选非首项“闻”后窗口消失 | [`e4b8ade997bb0a`，即 `中闻\n`](evidence/native-ime-x11/result.json) |

[首轮候选](evidence/native-ime-x11/during.png) · [剩余音节候选](evidence/native-ime-x11/remaining.png) · [上屏、回车前](evidence/native-ime-x11/after.png)。三帧来自 X11 根窗口而非页面截图。[预编辑框](evidence/native-ime-x11/during.json) 自 `(1040.14,87)` 起，高 16 px；[原生窗口](evidence/native-ime-x11/during.window) 自 `(1040,102)` 起，308×31，贴预编辑框左下侧，越过 pane 但未被裁剪，也没有超出屏幕。[第二轮仍可见](evidence/native-ime-x11/remaining.window)，[上屏后已取消映射](evidence/native-ime-x11/after.window)。采样帧中 textarea 保持焦点，`.xterm-mount.scrollLeft` 始终为 0。

**复测方法：** 只在不连宿主桌面的 Linux 隔离环境操作；不要把以下按键工具指向当前桌面。本次用 `bwrap --unshare-all --clearenv`，私有网络、PID、`/tmp`、`/run` 和空 HOME，不挂载宿主 X socket、D-Bus socket、桌面运行目录或输入设备。Xvfb、Fcitx 及词库从校验过的 Ubuntu Jammy deb 解到临时目录，无需在宿主安装。也可在具备这些依赖的一次性虚拟机内复测：

1. 在同一个私有 `dbus-run-session` 下启动 `Xvfb :81 -screen 0 1440x900x24 -nolisten tcp`；仅在该会话设置 `DISPLAY=:81 GTK_IM_MODULE=fcitx XMODIFIERS=@im=fcitx`。临时 Fcitx profile 只配 `keyboard-us` 和 `pinyin`（默认 IM 为 `pinyin`）；启动 `fcitx5 -D --disable=notifications,notificationitem,kimpanel`。使用空的 Harbor 数据目录和新项目。
2. 启动生产 Electron 主模块 `apps/desktop/electron/main.mjs`，参数 `--ozone-platform=x11 --gtk-version=3`，窗口在 `(0,0)`、内容 1440×900。设置上述终端字体、DOM 渲染器，打开该项目的本地 Shell。运行探针：`python3 -c 'import os,sys,pathlib; print("."*(os.get_terminal_size().columns-2),end="",flush=True); pathlib.Path("received.bin").write_bytes(sys.stdin.buffer.readline())'`。核对内核列数、焦点和实际光标列，勿把窗口右沿与 pane 右沿混为一谈。
3. 在隔离会话 `fcitx5-remote -o`，用 `xdotool type --delay 120 zhongwen` 输入拼音，`xwininfo -name 'Fcitx5 Input Window'` 取几何和映射状态，`import -window root during.png` 留完整候选窗。照表分两次在全新会话中按数字选词，回车前再次截图，回车后用 `od -An -tx1 received.bin` 核对字节。不同词库、历史学习可能改变编号，应以当次截图为准。

**范围：** 这是真实 Linux 输入法引擎、系统候选窗口、Electron 与本地 PTY 链路的通过记录，不是物理桌面验收。屏幕是无窗口管理器的 Xvfb，按键来自 XTEST；没有验证实体键盘、用户当前桌面、Wayland 合成器、多显示器、分数缩放或其他输入法。

## 基线 MR 的本地复核

提交 `d970af0` 的 Rust 工作区测试 91 项通过，Clippy、前端类型检查与生产构建通过；Web、SSH、Node、Electron、IME 五个项目共 19 项通过（56.4 秒）。这一结果不代表 GitLab CI 状态或原生候选窗验收。

## 重跑与诊断

先 `cargo build -p harbor-daemon -p harbor-cli && pnpm build:web`。分别运行 `pnpm test:e2e`（Web）、`pnpm test:e2e:remote`（Docker SSH）、`pnpm test:e2e:node`（Docker Node）、`pnpm test:e2e:electron`（生产 Electron）。单个测试用 `pnpm exec playwright test --project=node -g 'across Hub restart'` 等标题筛选。普通运行不需要开交互 UI，也不使用真实 Agent 账号。

四项目一起跑时，为本轮分配新的 `--output` 目录和 `PLAYWRIGHT_HTML_OUTPUT_DIR`，以免下次覆盖失败截图、trace 和 HTML 报告。缺 Docker 或浏览器属于环境阻塞，不是通过；依赖共享夹具的用例应注明是否独立重跑过。真实输入法另列实机记录，不用 headless 截图替代。

## 重构前集成回归（2026-12-07）

集成分支 `feat/workbench-ui-font-size` 已包含远端画廊和 MP4、TUI 鼠标上报、Claude Stop 与后台通知、Project 折叠、SSH 清单空状态、Mermaid 和独立字号。生产构建通过；`pnpm exec playwright test --project=web --project=remote --project=node --project=electron --project=ime-right-edge --workers=1` 完整通过 35 项。Rust 工作区 91 项和 Clippy 通过。Linux 原生 Fcitx 5 候选窗的独立证据见上文，用户随后确认 Linux 实际桌面验收通过。

## Gate 4（Phase 2 前期架构重构）本地自动化基线（2026-12-12）

完成 Waves 0–5 与 Stage 1–4 架构治理后（`PROTOCOL_VERSION = 4`、`NodeCore`、SSH 自动引导、6 Zustand Store 与按需分包）在本地 Linux 环境串行复核结果：

- **Rust 工作区**：`cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings` 与 `cargo test --workspace` 共 **178** 项全部通过（`harbor-cli` 4 + `harbor-core` 30 + `harbor-daemon` 75 + `harbor-daemon` 集成测试 66 + `harbor-protocol` 3）。
- **前端与桌面**：Vitest **23** 文件 **93** 项通过，`pnpm test:desktop` **15** 项通过，`pnpm check:e2e` 与 `scripts/check-versions.mjs`（`v0.2.1`）通过；`pnpm build:web` 生产首屏 HTML JS 合计 **930.82 kB**（阈值 `< 1100 kB`，零预览/编辑器/WebGL 预加载）。
- **5 套 Playwright 基线 + UI 画廊（零跳过）**：`ime-right-edge` **1/1**、`electron` **6/6**、`node` **4/4**、`remote` **8/8**、`web` **54/54**（合计 **73/73**），`pnpm capture:ui` **2/2** 生成 8 张关键帧 PNG 与 `index.html`。
- **范围声明**：以上无头自动化基线不包含且不替代重构后的 **Linux 物理桌面真机 Fcitx 5 IME 复核** 与 **GitHub Actions `ubuntu-latest` 真实 `musl` 构建+SSH 部署冒烟**，这两项保留为 Gate 4 外部最终签收条件。
