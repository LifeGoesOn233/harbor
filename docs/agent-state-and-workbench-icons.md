# Agent 状态与工作台图标调研

2026-12-07 调研，2026-12-08 实施。下文的现状、采样与接口草案以研究基线 `7b527ec` 为准。

## 实施结果

- **A · 菜单。** Project、侧栏 Session 和终端正文使用与 Tab、文件菜单一致的 Lucide 动作图标。右击目标、字号和菜单布局有浏览器回归。[工作台回归](../tests/e2e/workbench.spec.ts)
- **B1 / B2 · 信号与轮次。** daemon 解析旧分号和原生冒号格式；原生回复字段不进入通知。普通输入、重绘及静默只影响活动记录。顶层开始信号或供应商 ID 能识别轮次时，重复结束只通知一次。协议保留无可靠边界的旧 Stop 行为。[OSC 解析](../crates/harbor-daemon/src/osc.rs) · [轮次跟踪](../crates/harbor-daemon/src/turn.rs) · [两轮通知回归](../tests/e2e/claude-stop-workbench.spec.ts)
- **C · 协议。** 执行端按进程生成代次，HTTP 快照与 WS 增量携带相同结构的可选 `facts`。Remote Node 重连后恢复当前快照。旧客户端可以读取 `state`，旧 Hub 也可以驱动新版侧栏。[协议](protocol.md) · [Node 重连](../tests/e2e/remote-node.spec.ts) · [旧 Hub 兼容](../tests/e2e/daemon-profiles.spec.ts)
- **D · 展示。** 侧栏、Tab、States 和命令面板使用统一状态映射。每个客户端单独确认最近结果，`done → idle` 后后台客户端仍能看到 Done。聚焦终端抑制桌面提醒。形状和标签区分等待回答、审批和阻塞，减少动态效果时保留静态标识。[双客户端回归](../tests/e2e/session-status-workbench.spec.ts) · [视觉规范](DESIGN.md)

供应商采样范围见下表。各 CLI 的真实工具审批、模型主动提问、取消和异常仍按版本逐项取证。`7501;?` 应答保持关闭；Claude 沿用调用级 hook。

## 建议先做什么

用户看一眼侧栏，应当能决定「继续等」「回去回答或审批」「去看结果」。现在 Harbor 已经能知道 PTY 何时退出，却也会把普通重绘当成开始工作、把等待回答当成审批。优先修正这些事实，再让侧栏、Tab 和通知使用同一份解释。菜单图标可以并行整理，状态动画等语义稳定后再调整。

本文覆盖 [非阻塞清单](../TODO.md) 的四项开放需求：Agent 状态检测、信息展示、状态动效和前端动作图标。沿用 [ADR 0004](adr/0004-daemon-frontend-responsibilities.md)：daemon 报告数据和操作结果，前端选择文案、图形、布局和提醒。Project 可以为空，状态归 Session；用户设置的 Project 图标继续作为项目数据。本次未改协议、运行中的工作台或用户的 CLI 配置。

## 现状与可复现证据

协议的 `SessionState` 只有 `working / waiting_approval / idle / done / stopped / exited`，另有 `exit_code`。当前实现让一个值同时回答进程是否存活、终端是否有流量、这一轮是否结束以及人是否需要动作。前端 States 的 `Needs Input` 组只收 `waiting_approval`，行内标签却叫 `Approval`；`Idle / Stopped` 同时收活着的空闲会话、被停止的会话和退出的会话。Tab、命令面板、侧栏已经复用状态 glyph，这是可以保留的入口。[协议](../crates/harbor-protocol/src/lib.rs) · [侧栏分组](../apps/web/src/components/LeftSidebar.tsx) · [状态组件](../apps/web/src/components/SessionStateBadge.tsx)

**受控 PTY 实测。** 使用当前 release daemon、独立临时数据目录、回环随机端口和合成 Session，通过 HTTP 查询状态、通过 `/ws` 计数。以下测试没有模型参与，专门检验 Harbor 如何解释已知输入。

| 输入 | 实际观测 | 产品影响 |
| --- | --- | --- |
| Shell 输出 `ready`；1 秒后发 OSC 9 文本 `Waiting for input`；再等 2 秒仅输出 `redraw`；5 秒后 `exit 7` | 约 0.0 s `working` → 1.0 s `waiting_approval` → 3.0 s `working` → 7.1 s `idle` → 8.1 s `exited(7)` | 等回答被解释成审批，重绘解除审批，静默改变本轮状态。最后的退出码来自进程，可以保留。时间是一次运行的采样值。 |
| 给同一个存活的 `/bin/cat` Session 连续 POST 两个相同的 `done` hook | WS 收到一次状态变更、两次完成通知 | 如果 CLI 通知和 hook 描述同一轮，用户可能收到双提醒。事件无轮次标识时也不能简单永久忽略相同状态。 |
| 对上一个 Session 调用 `paste`，传 `text="draft", submit=false` | Session 立即从 `done` 变为 `working` | 编辑下一条草稿、投递未提交引用并不证明下一轮已经开始。 |

最小复跑方法：启动单独的 `harbor-daemon --port <空闲端口> --data-dir <临时目录>`，另建测试 Project。第一行用 `POST /api/sessions` 指定 `command=/bin/sh`，参数为 `-c` 和下列脚本，通过 `GET /api/sessions` 每 100 ms 记录状态变化。后两行用 `/bin/cat`，先连接 `/ws`，向 `/api/hooks/agent` 连发两个相同的 `{session_id, state: "done"}`，再向 `/api/sessions/{id}/paste` 发未提交文本。完成后停止测试 Session 及临时 Hub。

```sh
printf ready
sleep 1
printf '\033]9;Waiting for input\007'
sleep 2
printf redraw
sleep 5
exit 7
```

这些现象可以定位到实现：所有输出都会更新 `last_output_at`；显式完成和审批只固定 1.5 秒；`working` 静默达到 3 秒后由 watchdog 转 `idle`。`write_input` 会清除固定状态。OSC 通知匹配英文子串，`input` 与 `permission` 走同一分支，`complete` 甚至可命中 `incomplete`（源码推演）。退出来自 `child.wait()`；显式停止另有路径。Hook 通知的发出独立于 `state_changed`。预设目前只给 Claude 注入调用级 `Stop` 回调，且没有转发对话正文。[PTY 状态处理](../crates/harbor-daemon/src/pty.rs) · [OSC 解析](../crates/harbor-daemon/src/osc.rs) · [内置预设](../crates/harbor-core/src/preset.rs)

## 三种 CLI 的接入选择

### 本机 PTY 和解析器回放

在临时空目录和隔离配置中，以 110×40 `xterm-256color` 启动真实可执行文件；收集 PTY 输出后按 127 字节一块喂给本版 `OscScanner`。下表计数只代表 OSC 层；前文独立 Hub 实验单独验证了 watchdog、输入、hook 和退出处理。未将对话原文、账号信息或原始终端记录纳入仓库。

| CLI / 条件 | 本机捕获的终端字节或 hook 记录 | Harbor 的解释及结论 |
| --- | --- | --- |
| Codex `0.174.0`，原生交互 TUI，回环 Responses 测试服务提供两次合成答复 | 启动 `7501;state=idle:app=codex`；两轮各发 `working` 和 `done`，轮间或退出前另有 `idle`，结束时 `state=clear`，进程退出码 0 | 回放得到 22 个标题、**零个状态事件**。单帧 `7501;state=done:app=codex` 未被识别；阳性对照仅把 `:` 换成 `;` 即得到一个 Done。真实客户端已给出完成信号，首选修解析器，无需更换成 App Server。 |
| Claude Code `2.1.337`，受控目录、工具关闭、实际供应商完成两轮短回复 | 启动发 `7501;?`，此次未应答探测；有 OSC 标题变化。第二次用临时只读观察 hook，精确得到 `SessionStart → UserPromptSubmit → Stop → UserPromptSubmit → Stop → SessionEnd` | 两次 OSC 回放均为零个状态事件（分别有 8、13 个标题）。顶层 hook 可以区分「本轮结束，CLI 仍在」和「会话结束」。这两轮没有触发审批或输入类工具；有能力应答时的 OSC 行为仍待验证。 |
| agy `1.5.25`，隔离目录启动，停在登录界面 | 默认先发 `7501;?`；仅对测试进程设 `AGY_CLI_OSC7501=on` 后出现 `7501;state=blocked:kind=auth:app=antigravity:msg=…`（需登录），退出前发 `idle`，退出码 0 | 两种捕获均解析出零个状态事件。此帧的状态是 `blocked`，工作台显示 `Blocked`。登录是本次采样的触发条件。首次设置还观察到 `blocked:kind=question`；这是设置界面，工具审批、模型主动提问和失败轮次仍待采样。 |
| agy `1.5.25`，2026-12-08 补测：文件授权、真实 PTY 和真实服务 | 同一进程连续回答两个无工具问题，答案均符合预期；两轮各观察到 `idle → working → done`。正常关闭又发 `idle`，进程退出码 0。 | 可用显式 `done` 识别本轮结束，用进程等待结果确认退出。`done` 帧的 `msg` 在样本中携带了编码后的回复；状态映射只需读取 `state`。本次观测点为 CLI 的 PTY，尚未验证 Harbor UI 端到端展示。 |

文件授权实测方法（Linux，agy 1.5.25）：在空工作目录和临时 HOME 中，仅将本机已授权的 agy OAuth 条目写入 `$HOME/.gemini/antigravity-cli/antigravity-oauth-token`（文件 `0600`，临时根目录 `0700`）。测试进程设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 并断开 D-Bus 凭据服务；`agy usage --json` 成功，`agy -p` 得到预期真实回复。交互测试沿用本机已有的 `cache/onboarding.json` 设置选择，并设 `AGY_CLI_OSC7501=on`，以 `--mode plan --sandbox` 启动。首次设置与 OAuth 是两个独立条件。测试结束自动清除凭据副本。此过程仅用于验证 CLI 信号，Harbor 运行时无需读取 OAuth 文件。

**第一项技术验证应是兼容 OSC 7501 两种字段格式。** 保留 Harbor 既有分号格式，按供应商实际字段和转义约定解析冒号格式，覆盖 BEL / ST 终止、跨块、带分隔符的消息和未知字段。`state=blocked` 映射为 `Blocked`，有无 `kind=auth` 均使用同一个状态标签。`clear` 清理瞬时指示，退出仍以进程事件为准。Codex 的 `done → idle` 可保存最近一次轮次结果，后续 `idle` 不能抹掉尚未查看的完成事件。对 `7501;?` 先验证已安装版本的应答协议；由持有 PTY 的执行端统一应答，多窗口打开时也只回复一次。尚未验证应答协议前，保留现有 Claude hook 路径。

### 供应商接口和适用范围

**官方文档提供候选信号，实际选择取决于已安装版本和启动方式。** 让供应商现有 TUI 保持在用户的 PTY 中，先选能旁路观察的事件。轮次结束 hook 可能允许别的处理器请求继续，审批前回调也可能被规则自动放行；适配器要核对事件时间点，不能把所有前置 hook 直接当作最终结果。

| CLI | 优先验证的信号 | 准确性边界与选择 |
| --- | --- | --- |
| Claude Code | 顶层 `UserPromptSubmit`、`Stop`；`StopFailure` 区分 API 错误；`PermissionRequest`、`Notification` 的具体类型及输入类工具事件可交叉验证 | 已有调用级 `--settings` 是合适入口。通用 `idle_prompt` 不能说明在等审批；MCP `Elicitation` 或明确问答工具只覆盖相应提问。`SubagentStop` 不结束顶层轮次。hook 只观察，用户自己的继续执行规则优先。[官方 hook 参考](https://code.claude.com/docs/en/hooks) |
| Codex CLI | 支持版本可观察 `UserPromptSubmit`、`PermissionRequest`、`Stop`、`Interrupt`；传统 `notify` 的 `agent-turn-complete` 可带 thread/turn ID | 先验证普通交互 TUI 是否启用该钩子、是否需要用户信任、是否与既有配置共存。`notify` 还可能包含输入及最后回复，应在本机提取最少字段。App Server 有 `turn/started`、`turn/completed`、审批和请求输入事件，适合由客户端管理的线程；独立启动 App Server 不能证明接到了当前 PTY。现阶段保留原生 TUI。[Hooks](https://learn.chatgpt.com/docs/hooks) · [通知配置](https://learn.chatgpt.com/docs/config-file/config-advanced) · [App Server](https://learn.chatgpt.com/docs/app-server) |
| Antigravity CLI (`agy`) | 官方列出 `SessionStart`、`PreToolUse`、`PostToolUse`、`PreInvocation`、`PostInvocation`、`Stop` | `PreInvocation` / `PostInvocation` 围绕一次模型调用，一轮可有多次；`PreToolUse` 也能在无需人工审批时触发。`Stop` 涉及执行循环，可能继续且后台任务可存活。优先试顶层轮次结束，本版本缺少专用输入请求证据时保留未知。安装插件或修改长期配置前单独确认支持的作用域。[官方 CLI Hooks](https://antigravity.google/docs/hooks/?tab=cli) |

现有[真实 Agent 测试](../tests/e2e/real-agents.spec.ts)对 Claude 断言 `done`，对 Codex 只断言没有退出；另一个[Stop 回归](../tests/e2e/claude-stop-workbench.spec.ts)用替身驱动真实 PTY。它们能保住已经验证的行为，但单凭通过这些断言无法确认三款 CLI 的全部状态。

## 参考产品怎样分配注意力

以下是公开源码或官方说明，未实机走查四款产品。右列是针对 Harbor 的取舍。

| 产品 | 可核查的做法 | Harbor 采用的部分与限制 |
| --- | --- | --- |
| T3 Code | 侧栏将 `Approval` 与 `Input` 分开，配盾牌和问句图形；未读完成可显示勾和 `Done`。终端进程的脉动有 `motion-safe` 条件。[侧栏实现](https://github.com/pingdotgg/t3code/blob/1773b175cbc4001c4766e4ddece5a294c3376a93/apps/web/src/components/sidebar/SidebarThreadRow.tsx#L912-L985) · [进程指示器](https://github.com/pingdotgg/t3code/blob/1773b175cbc4001c4766e4ddece5a294c3376a93/apps/web/src/components/ThreadStatusIndicators.tsx#L949-L1019) | 借鉴让人从列表看出需要哪一种回应。只有收到对应信号才细分，避免把「终端存活」显示为「Agent 思考中」。 |
| Paseo | 会话失败后，读过会清掉未读提醒，错误状态仍可保留到下一轮；运行、需要输入和待读结果各有视觉表示。[生命周期](https://github.com/getpaseo/paseo/blob/9bcdfe1873008e5088eccf8f46dd781891d0df63/docs/agent-lifecycle.md) · [图标组件](https://github.com/getpaseo/paseo/blob/9bcdfe1873008e5088eccf8f46dd781891d0df63/packages/app/src/components/status-icon.tsx#L38-L76) | 分开事实和已读。点击异常退出的会话可清掉提醒，但仍应显示退出码。小尺寸首先保证一个主图形可辨认，再决定是否叠角点。 |
| Orca（stablyai/orca） | 终端标签及工作树行用旋转标记和问号帮助扫描多个会话；普通 shell 或未识别的 CLI 可以没有状态图标。绿色在相应上下文也可代表安静，并不能证明成功。[官方图例](https://orca.dev/docs/model/agents-sessions) | 借鉴对未知 Agent 的克制降级。Harbor 用自己的 Project → Session 模型，也避免把安静和完成映射成同一图形。 |
| Alma | herdr 集成可按状态排序，移动端优先展示等待回复或审批的会话；可先看折叠的工作步骤，需要时切到终端。[移动端介绍](https://alma.now/#mobile) · [herdr 集成](https://alma.now/docs/features/herdr) | 借鉴专门的待处理分组和渐进展示。保持 Project 手动顺序与终端主舞台；不照搬聊天转录或用状态变化不断重排用户的项目。这里的证据仅覆盖所引集成。 |

## 如何表达状态

优先让 daemon 在内部区分以下事实，再决定协议字段名。UI 可以用一个主标签表达它们，不需要把所有维度同时放到一行。

| 问题 | 建议保留的事实 | 更新依据 |
| --- | --- | --- |
| 进程还在吗？ | 存活、用户停止、退出；可选退出码；连接暂时未知 | PTY 生命周期及执行端快照。Hub 到 Remote Node 断连只改变可观测性；重连后以 Node 快照校准。 |
| 这一轮到了哪里？ | 未观察到轮次、执行中、等待回答、等待审批、已结束；已知时区分成功、失败、中断 | 同一顶层轮次的明确事件。子 Agent 或单个工具完成只更新自身证据。把「轮次结束」和「此任务成功」分开。 |
| 最近看到什么？ | 输入／输出活动、最后明确语义事件的来源与时间 | 字节流用于表示近期活动。普通键入、重绘、静默和自由文本通知单独出现时不提升为轮次事实。 |

**冲突处理建议。** 同一进程实例结束后忽略迟到的旧 hook；同一 Session 重启要分配新的执行代次，避免上次运行的完成事件套在新进程上。明确的回答／审批请求维持到对应解决、下一轮或退出。识别不到细分原因但有明确人工请求时显示「需要处理」；只有零散 I/O 时显示「运行中，任务状态未知」，静默时无需转成 Done。有明确进程退出码 0 时显示「已退出」；非零显示「异常退出 · 7」等具体事实。用户主动停止显示「已停止」。

**同步和通知。** 新协议优先通过可选字段扩展 Session 快照和事实事件，过渡期保留旧 `state` 给旧前端。新前端连接旧 Hub 时隐藏无证据的细分。复用供应商已有的轮次／请求 ID，加执行代次和事件类型区分重复、下一轮和迟到事件；没有 ID 时，对同一代次同一未解除的人工请求只提醒一次，不声称可以精确识别所有轮次。重连先取快照，恢复当前徽标；历史回放不补弹桌面通知。优先覆盖本机及 Remote Node；纯 SSH 未验证能送回结构化事件时退回 PTY 生命周期和活动。观测 hook 仅传必要标识、事件类型及可选结果，不转发完整 hook stdin、终端正文或审批内容，不改变用户已有审批决定。

### 接口草案与转移表（实施前评审）

建议在 `SessionSummary` 和 `session_state_changed` 增加可选 `facts`，两处返回同形快照。旧 `state` 和已有事件继续可读。以下是拟议的线格式；`?` 为可缺省，时间为 Unix 毫秒，`seq` 在同一代次内单调递增。

```text
facts = { generation: UUID, seq: integer,
  process: running | stopped | exited, exit_code?: integer,
  turn: unknown | working | needs_input | approval | blocked | idle | ended,
  turn_id?: string, request_id?: string,
  source: hook | osc7501 | none,
  last_turn_outcome?: { id: string, result: finished | failed | interrupted, at_ms: integer },
  activity?: { last_input_ms?: integer, last_output_ms?: integer } }
```

执行端在每次拉起进程时生成 `generation`，Node 存活期间由 Node 持有，Hub 重连取同一代次快照；连接中断时前端标记数据过期并保留上次快照。`last_turn_outcome.id` 由执行端生成，一次确认的轮次结束只生成一个；前端按 Hub、Session、代次保存最后已读的结果 ID。`done → idle` 仍能查看最近结果，查看结果也不会修改进程状态。活动时间按需合并，避免按 PTY 字节广播。旧协议遇到无法表达的 `blocked`／`needs_input`，旧视图用既有保守状态及通用提示，不伪报审批；新客户端连接旧 Hub 时只消费其实际提供的粒度。

| 输入和前置条件 | daemon 更新 | 通知及冲突裁决 |
| --- | --- | --- |
| 显式停止／子进程退出 | 更新 `process` 和已知退出码，结束该代次的活跃请求 | 同代次迟到的轮次事件无效。旧代次事件直接丢弃。重启用新代次。 |
| 顶层提交／明确 `working` | 进入执行中；有供应商轮次 ID 则关联，无 ID 时在明确新一轮开始时建立本地轮次 | 普通输出不可覆盖明确状态；同轮重复开始不重置待提醒记录。 |
| 明确的输入请求／审批请求／`blocked` | 分别进入 `needs_input`／`approval`／`blocked`，记录可用请求 ID | 同一个仍未解除的请求只提醒一次。仅前置工具调用而未确认实际阻塞，不产生审批提醒。 |
| 同轮明确恢复、结束、失败或中断 | 恢复时解除相应等待；结束时写 `ended` 和最近结果。随后显式 `idle` 仅更新 `turn` | Hook 与 OSC 描述同一轮时合并。Claude 优先顶层 hook，已验证的 Codex／agy 优先结构化 OSC；辅助源只补主源没有提供的事实。同轮两个结束信号只提醒一次，连续两轮各提醒一次。无轮次 ID、无可靠开始事件时无法判定两个 Stop 是否重复，保留原生主源通知，不做永久同态去重。 |
| OSC 9/777 自由文本、标题、普通 PTY 重绘、静默 | 通用通知保留其内容类别；标题只更新标题；流量或静默仅影响活动信息 | 文本中出现 `input`、`incomplete` 不能覆盖已确认的请求或轮次；静默不产生完成通知。 |
| 裸输入，包括方向键、Esc、鼠标上报、未提交粘贴及回车 | 记录输入活动；有轮次信号的 Agent 等明确开始。无信号 Shell 只展示进程及近期活动 | 按键本身不能证明已批准、开始或完成一轮。不要为 Shell 虚构任务完成态。 |
| `7501;?` 探测或协议应答 | 保持状态及用户活动不变 | 在版本与应答字节实测前不开启。若实现，由 PTY 所有者处理实时探测，走无用户输入副作用的写入路径；验证 xterm、两个订阅者及回放不会额外应答。Claude 继续用已验证的进程级 hook。 |

旧 hook 只有 Session ID 时，无法辨别重启前的晚到回调。新增适配器应带创建时注入的代次；旧回调在兼容路径上处理，不应宣称具有同等去重与隔离保证。涉及枚举和事件的改动同时评审 Rust 反序列化、TypeScript 类型生成以及新旧 Hub／Node／UI 混用。协议能力和发布节奏共享评审，按资源刷新仍可单独发布。

## 工作台如何展示

| 位置 | 常驻信息 | 交互与退化 |
| --- | --- | --- |
| Project 下的 Session 行 | Session 名称、一个主状态；第二行按已有布局提供节点和目录 | 等回答用问句图形加 `Needs input`，等审批用盾牌加 `Approval`，agy 报告阻塞时显示 `Blocked`。窄栏先收路径，再收非关键信息，状态文字和全称可通过焦点访问。Project 本身最多显示待处理会话数。 |
| Tab / 分屏头 | 名称、小状态图标；当前焦点仍用既有实心条 | 警示有静态形状及可访问名称。避免在已打开的同一个 Session 上重复展示多枚状态胶囊。 |
| States / 命令面板 | States 优先列「需要你处理」，组内保留回答／审批区别；执行中、轮次结束和进程结束分开 | 详情按需显示原因、来源、最后确认时间、退出码；同一个 Session 从任一入口都聚焦同一终端。缺少语义证据时允许显示未知。 |
| 桌面通知 | 后台人工请求、可确认的轮次结束；异常退出可单独开启 | 沿用已聚焦终端的免打扰判断。点击回到对应 Session。普通输出、静默、启动动画、正常退出不触发任务完成提醒。跨设备未读先作为各客户端偏好，另议全局已读。 |

例如两个标题相同的后台 Session，一个需要用户选择方案，一个需要批准工具。States 把两者并排放在「需要你处理」下面，行内保留 `Needs input` / `Approval`；打开前者后焦点落到其终端，另一个仍保持待处理。若同一时刻第三个 CLI 正常退出，它归入已结束进程，不增加待处理计数。实现者可用这个场景检验每一层是否传对了信息。

## 图标、排版与动效

沿用 Warm Obsidian 的密度、实心焦点条、语义色和已有 Lucide。图标分三类：**动作**表示按下后会做什么，**状态**表示已知事实，**身份**用于识别项目或 Agent。相同动作跨菜单共用同一个图标；状态也共用一组映射。Project 自定义图和 Agent 品牌标记属于身份，可以保持各自外观。[视觉规范](DESIGN.md) · [文件菜单](../apps/web/src/components/FileContextActions.tsx) · [上下文菜单定位](../apps/web/src/components/ViewportContextMenu.tsx)

| 表面 | 建议映射与布局 |
| --- | --- |
| Project 菜单 | 新建 Session 用 `SquareTerminal`，置顶／取消用 `Pin` / `PinOff`，重命名 `Pencil`，换图标 `ImagePlus`，归档／恢复 `Archive` / `ArchiveRestore`，删除 `Trash2`。把换图标按钮现有的右侧图形移入左列。 |
| 终端菜单 | 复制 `Copy`、粘贴 `ClipboardPaste`、清空 `Eraser`、查找 `Search`、向右／下分屏用横向／纵向分割图形、导出日志 `Download`。以两个窗格的实际排列验证分屏图形方向。快捷键右对齐，禁用项保留图标和文字，危险色用于删除。 |
| 状态图标 | 原型候选：执行中用带缺口的环、等待回答用问号气泡、审批用盾牌、轮次结束用勾、主动停止用方块、正常退出用退出门、异常退出用带叹号的形状。待处理或异常不能仅靠变色来区分。 |

提取一个菜单行呈现方式，保留各自点击处理、禁用条件和路径归属判断。列宽、线宽和间距先复用文件菜单的实测样式（已有 `1.15em` 图标），在用户字号下缩放；文本可读优先，快捷键不抢主标签。状态组件共用语义映射，避免 States 分组和行内文案各自解释协议。**只给明确执行中的状态做轻微循环动效**，复用已有 1.1 秒线性旋转；待处理保持静态，完成或退出即停止。减少动态效果时使用同样的形状和文案。已有 CSS 会关闭 `.dot-pulse`、`.spin-icon`，验收时要同时检查实际计算样式和静态可辨性。[菜单布局](../apps/web/src/styles/workbench.css) · [状态动画](../apps/web/src/styles/layout.css) · [减少动态效果](../apps/web/src/styles/modals.css)

工作区 `better-interface` 的证据要求、`better-ui` 的图形随文字权重和 `currentColor`、`better-typography` 的窄栏截断与可控字号、`better-motion` 的高频界面克制动效，都适合这里。两张问题截图直接显示了 Project 菜单图标位置不一致和终端菜单缺图标。隔离 Hub 配合真实无头 Chromium 实测，`waiting_approval` 行在普通模式显示 `Approval`，计算样式为 `harbor-pulse`；切换 `prefers-reduced-motion: reduce` 后标签仍为 `Approval`，动画名变为 `none`。这是可保留的退化行为。新排版及新动效尚属原型建议，本轮没有做完整的键盘、对比度或读屏认证。

## 实施顺序与验收

| 顺序 | 单独可交付的改动 | 合入前看什么 |
| --- | --- | --- |
| A · 菜单（独立 MR） | Project、侧栏 Session、终端正文补齐图标；已有 Tab 和文件动作作为基准，复用分屏 `Columns2 / Rows2` 等已有映射。 | 核对四个右键入口、字号、快捷键、禁用与危险态；右击非活动 Tab／Session 后动作仍命中原目标。 |
| B1 · 解析器（独立 MR） | 两种 OSC 7501 格式、跨块、终止符、字段边界、未知字段；收紧 OSC 9/777 自由文本推断。 | 同一真实 Codex／agy 帧进入当前 daemon 后能产生可表达的状态；`incomplete`、普通 `input` 不触发完成或审批。新状态词先覆盖解析测试。 |
| B2 · 状态稳定性（独立 MR） | 集中处理显式语义和普通 I/O。Claude 在调用级 Stop 之外验证顶层开始信号后再按轮去重；无可靠开始信号时保持保守行为。 | 重绘、长静默、方向键、Esc、未提交粘贴不抹掉显式状态。两轮完成提醒两次，同一可识别轮次重复结束只提醒一次。真实 Shell 仍可观察活动与退出码。 |
| C · 协议与 Node | 按上页草案评审代次、快照、结果和兼容性，再与 Session 能力字段协调协议发布。 | 测新旧客户端、迟到事件、同 ID 重启与 Node 断连恢复；重连取快照，无历史通知风暴。前置 A、B 可先独立交付。 |
| D · 展示和动效 | 增量扩展现有 `SessionStateGlyph` / `SessionStatePill`，共享形状和标签映射。回答用气泡、审批用盾牌、通用阻塞用独立阻塞符号；可共用待处理语义色。折叠 Project 保留待处理计数，只有出现新请求时才触发一次提醒。 | 常规／减少动效、灰度、窄栏、折叠 Project、双客户端已读与聚焦；无需区分多个琥珀色即可辨认下一步。补采具体供应商的审批、普通问题、取消和异常时按证据开放细分；未验证场景不阻塞前面各批。 |

相邻的三项架构整理仍按 [ADR 0004](adr/0004-daemon-frontend-responsibilities.md) 执行。状态字形应继承本机字号和字体；收到单个状态事件只更新对应 Session；各 Agent 可观测的事实有差异，UI 应消费 daemon 已确认的事实。这三点能与字体归前端、按资源刷新、Session 能力表达配合实施。优先沿用已有 HTTP/WS、PTY 和 React 组件，完成本轮调研不依赖开发新的会话编排系统。
