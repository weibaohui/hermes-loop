# hermes-loop — dsh 插件设计文档（v2，经平台源码实证修订）

> 把 Hermes 的 Learning Loop 移植成 dsh 插件：对话收尾后自动复盘，把有价值的经验蒸馏成可复用的 skill。
> 前置阅读：[research-hermes.md](./research-hermes.md)（Hermes 机制调研）。
>
> **v2 修订说明**：对 dsh 平台源码（~/projects/ts/deepseek-harness）做了实证调研，结论推翻了 v1 的两个核心假设——
> ① dsh 宿主插件**可以**订阅所有会话的 turn 结束事件（v1 以为没有）；
> ② skill 写入**不需要**跨插件 invalidate（chokidar watcher 自动失效）。
> 因此触发方案从"主 agent 自报端点"升级为**与 Hermes 同构的 session/event 订阅**，prompt 自报降级为兜底。
>
> **v2.1 修订说明（2026-08-28 设计评审）**：① suspects 全文注入在 §2/§4.1/§6 三处对齐；② hermes-prompt 补 `ctx.provide('hermesPrompt')` 服务标记，探测由不可行的"隐式探测"改为 `ctx.get('hermesPrompt', false)`；③ 输出协议补 `baseHash`/`baseDescription` 字段，read-before-write 升级为两步（CAS + 原子 rename）；④ pending 路径对齐 `DSH_HOME`；⑤ 补 log-only 模式行为、生命周期清理、abort 链路伪代码、触发计数语义、skills-management rank 脚注。

## 0. 对等性结论：能，且保真度比 v1 方案高

| Hermes 机制 | dsh 对应物 | 对等性 |
|---|---|---|
| turn 尾部触发（turn_finalizer） | 宿主插件 `ctx.on('session/event', (session, event) => event.type === 'turn/end')`，无标签 ctx 收到**所有会话**（含前台 UI 会话）的事件 | ✅ 完全对等，甚至更干净（不需要改 agent 运行时） |
| fork 重放全量对话 | `session.deriveMessages()` 拿完整消息转写 → 截断/摘要后作为 review agent 输入 | ✅ 对等（差异：dsh 无 prefix cache 复用，成本靠截断与阈值控制） |
| fork 工具白名单（只有写入口） | `agents.create({ setup: (agentCtx) => agentCtx.tools.restrict({ allow: [...] }) })` | ✅ 对等，比 Hermes 的运行时拒绝更早生效 |
| fork 不污染会话库 | review agent 用独立 sessionId + `meta: { origin: 'subagent' }`，且 dsh 侧它本来就是独立会话 | ✅ 对等（Hermes 用 `_persist_disabled`，dsh 靠进程隔离天然成立） |
| 前台优先、review 可中断 | `agents.create({ signal: AbortSignal })`；新 turn/start 到来时 abort 旧 review | ✅ 对等 |
| `skill_manage` 写入 + read-before-write 守卫 | 插件代码直接写 skill 目录 + 自研守卫（见 §6） | ✅ 对等 |
| skill 写入即对后续会话可见 | skill-filesystem 的 chokidar watcher（~200ms 稳定阈值）自动 invalidate registry，下一个 pre-step 重新 snapshot，digest 变化即发布新目录消息 | ✅ 对等，**无需跨插件 invalidate**（实证：skill-filesystem/src/index.ts:528-588） |
| MEMORY.md/USER.md | `~/.dsh/memory/{MEMORY,USER}.md` 双库 + 每会话首条 `agent/pre-step` 一次性注入（v0.3.3 起从 `systemPrompt.context()` 迁出，设计见 §12.2） | ✅ v0.5 |
| Curator 定时维护 | `ctx.effect` + setInterval（scheduled-items 模式） | ✅ v3 |
| write_approval 审批 | pending 目录（已实现；**审批 UI 经评审决定不做**——Hermes 侧也只有 CLI 斜杠命令没有 GUI，dsh 侧 pending JSON 可直接手批） | ✅ 宿主侧 v0.1 / UI 取消 |

**结论：dsh 插件机制可以对等实现 Hermes Loop 的全部核心功能，且不需要任何 dsh 平台改动。**

## 1. 平台实证要点（设计所依赖的证据）

以下均已在 deepseek-harness 源码中核实（文件:行号）：

1. **事件作用域**：cordis 全进程共享一张监听表（vendor/cordis/src/context.ts:80、events.ts:165-175），分发时按载体 filter 过滤——**无标签的宿主插件 ctx 放行全部事件**；scope 标签只用于"事件沿 scope 链向上流"。权威用例：apiproxy 用 `ctx.on('session/event', ...)` 处理 turn/end（packages/host/apiproxy/src/api-proxy.ts:3412-3421）、`ctx.on('agent/status', ...)`（:3497）。
2. **turn/end 是会话日志事件**，不是 cordis 事件名：载荷 `{ turn, reason }`（packages/core/session/src/types.ts:252），reason ∈ completed/aborted/blocked/error/max-tokens/interrupted（:145-166）。监听器第一参数就是 session 对象，`session.id` 即会话 ID。
3. **转写读取**：`session.deriveMessages()`（session/src/index.ts:726-750，缓存+深冻结）拿 LLM 消息历史；`session.events` 拿全量事件日志。turn 边界不等待 flush——读内存 events 即可。
4. **agents.create**：`{ sessionId, meta: { cwd, agentPreset, origin }, agentOptions: { provider, model }, signal, setup }`（packages/core/agent/src/index.ts:405, types :80-133）；`followup(message)` source.kind 合法值 user/plugin/model/tool（llm/src/message.ts:100-105）；`whenIdle()`（runtime-types.ts:87-93）。
5. **工具白名单**：`setup(agentCtx) => agentCtx.tools.restrict({ allow })`（packages/core/tools/src/index.ts:680-686；范例 subagent/src/child-agent.ts:157-176）。多条 restrict 相交。
6. **skill 可见性**：`<available_skills>` 目录不是 system prompt，而是每个 agent pre-step 注入的 user message，description 归一化上限 **500 字符**（packages/skill/tool-skill/src/index.ts:27,390-394——不是 Hermes 的 60）；sha256 digest 对比，变化即替换目录消息（:220-236,279-311）。
7. **skill 目录 rank**（skill-filesystem/src/index.ts:36-43,241-261）：项目 `<root>/.dsh/skills`(100) / `<root>/.agents/skills`(200) / custom(300) / 用户 `~/.dsh/skills`(400) / bundled(600)，项目级遮蔽用户级——**per-workspace skill 目录天然存在**（项目根按 cwd 向上找 .git 解析）。⚠️ 脚注：skills-management 插件对**同一个用户目录**（installedDir）注册了 rank=100 的 ntd-skills provider（skills-management/src/index.js:28），会遮蔽内置 user-dsh 的 rank=400 条目——同一 skill 出现双条目时以 rank 100 者为准。hermes-loop 只要写入的**目录路径正确**（`~/.dsh/skills/`，尊重 `DSH_HOME`），两个 provider 都能扫到，无需关心谁遮蔽谁。
8. **frontmatter 校验**：必填 name（kebab-case `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`）+ description 非空（skill/src/index.ts:20,34-36；skill-filesystem :810-819）；**没有 description 长度上限**（500 只是目录渲染截断）；不合法 warn 跳过、静默不可见。
9. **systemPrompt section**：按 order 稳定排序，同 order 共存（core/system-prompt/src/index.ts:504）；同层同名 section 注册**抛错**（:316-318）——hermes-loop 的 section 名必须与 hermes-prompt 的 `hermes:discipline` 不同。
10. **插件互通**：同一根层挂载的插件互相 `ctx.inject` 服务可用（无 isolate 调用，vendor/cordis/src/service.ts:61-63）；根层服务对 agent 子树可见，反之不可见（preset/mount.ts:14-16 的审计守卫）。
11. **客户端**：web 客户端**没有**对话完成事件的转发白名单（api/remotes/src/remote-events.ts:24-37），只有 `composerPhase` 响应式快照——客户端不适合做触发源（但不影响本设计，触发在宿主侧）。

## 2. 架构（v2）

```
宿主插件 apply(ctx)
  ctx.on('session/event', onSessionEvent)
      │  event.type === 'turn/end' && event.data.reason === 'completed'
      │  过滤：跳过自己 review 产生的会话（sessionId 前缀 / meta.origin）
      │  计数器：该 session 自上次 review 以来的 turn 数 / 工具调用数
      ▼  达到阈值（或 digest 启发式命中信号词）
review runner（串行队列，防堆积）
      │  transcript = session.deriveMessages()（末尾 N 条 + 截断）
      │  catalog   = ctx.skills.snapshot({ cwd: session.header.cwd })
      │             （name + description 清单；cwd 必传——不传拿不到项目级 skill）
      │  suspects  = catalog 中与 transcript 关键词匹配的 top-N skill，
      │             读全文注入（patch 质量的前提，见 §4.1/§8.1）
      │  agents.create({ sessionId: 'hermes-loop-review-'+uuid,
      │                  meta: { agentPreset: 'standard', origin: 'subagent' },
      │                  agentOptions: { provider, model },   // 可路由便宜模型
      │                  signal })
      │  setup: agentCtx.tools.restrict({ allow: [] })   // 纯分析，零工具
      │  followup(reviewPrompt + catalog + transcriptTail)
      │  await whenIdle()，事件泵收集最终 assistant/message
      ▼  解析结构化结论 { action: nothing|create|patch, ..., memory? }   ← v0.5 双结论（§12.3）
skill writer                                   memory writer（§12，同队列串行）
      │  CAS 守卫：patch 前重读目标文件比对 baseHash（§6 两步守卫①）    │  去重/不可见字符与凭据扫描/限额/oldText 唯一定位（§12.4）
      │  临时文件 + 原子 rename 写入（守卫②）                          │  整文件重排 + atomicWrite → ~/.dsh/memory/{MEMORY,USER}.md
      │  frontmatter 校验（kebab-case name、非空 description、≤500 字符）
      │  mode=auto → 写入目标目录；mode=approval → stage 到 pending/；
      │  mode=log-only → 仅 ctx.logger.info 输出结论，不落盘
      ▼
可见性：skill 走 chokidar watcher 自动 invalidate（~200ms）→ 下一会话 pre-step 可见；
        memory 走每会话首条 agent/pre-step 一次性 user 消息（会话首冻结）——写入/手改下个会话生效（§12.2）
```

**与 Hermes 的关键差异（有意为之）**：
- **review agent 零工具**（Hermes 给它 memory+skill_manage 两个写入口）。dsh 侧改为：既有 skill 清单经 `ctx.skills.snapshot()` 注入 prompt，review agent 只输出结构化 JSON 结论，写入由插件代码执行。守卫更硬、审批更容易做，代价是失去 Hermes 的"review 中多轮检索 skill 全文"能力（v1 接受；v3 可给 review agent 只读的 skill 工具）。v0.5 起 memory 出口恢复——仍是零工具，双结论协议里多一个 `memory` 字段，写入照旧由插件代码执行（§12）。
- **触发阈值由代码实现**（Hermes 也是代码触发 + LLM 评估，这一点同构）。

## 3. 触发策略（对齐 Hermes turn_finalizer）

订阅 `session/event`，对 `event.type === 'turn/end' && data.reason === 'completed'` 的每个事件：

1. **排除自身**：sessionId 以 `hermes-loop-` 开头、或 `meta.origin === 'subagent'` 的会话不触发（防自反馈，对应 Hermes 的 cron 会话排除）；
2. **排除 aborted/interrupted**：被中断的 turn 不复盘（Hermes 同款规则）；
3. **计数触发**（阈值可配，默认对齐 Hermes）：
   - `turnInterval`（默认 10）：该会话自上次 review 以来累计的 completed turn 数。**重置时机**：review 进入执行（进入 runner）即重置——被 abort 的 review 同样视为已消耗该窗口，不因 abort 而立刻重触发同一批 turn；
   - `toolCallInterval`（默认 10，可选）：**自上次 review 以来的窗口累计** tool/call 事件数，与 turnInterval 平行、任一达标即触发。⚠️ 与 Hermes 原版有意差异：Hermes 是"单 turn 内工具迭代数"（turn_finalizer 单点决策），本设计改为窗口累计——事件订阅模型下没有单点收尾位置，窗口累计语义更稳定；
4. **信号加速**（Hermes 没有、dsh 侧补的廉价启发式，可选）：窗口内的 tool/call 出现过高失败率、或 assistant 文本命中用户纠正词表（"不对/别这样/too verbose"等），可把阈值打折——v2 再做，v1 只用纯计数；
5. **冷却**：同 session 两次 review 最小间隔 `cooldownMinutes`（默认 30）；
6. **全局串行 + 前台取消**（并发逻辑，落地时最易写错，伪代码钉死）：

   ```
   perSession: Map<sessionId, { queuedTask?, controller? }>   // 每会话至多一条记录
   running:    controller | null                              // 全局串行

   turn/end(completed) → 达阈值：
     若 running 为空 → 出队执行(sessionId)
     否则 → 入队（覆盖该 session 旧的 queuedTask，每 session 至多排一个）
   turn/start(sessionId)：
     perSession.get(sessionId)?.controller?.abort()   // 取消运行中的该 session review
     丢弃 perSession.get(sessionId)?.queuedTask        // 只动本 session，不碰其他会话
   review 结束（完成/abort/超时）：
     controller 从 perSession 摘除 → 出队下一个 queuedTask
   ```

   对齐 Hermes 的 2 秒取消语义——dsh 侧排队任务直接丢弃即可，运行中的靠 AbortSignal；
7. **生命周期清理**：session/event 监听、review 队列、perSession map、每个在跑 review 的 AbortController 全部挂进 `ctx.effect()` 返回的清理函数（对齐 scheduled-items / skills-management 的做法），dispose 时 abort 全部在跑 review 并清空队列，防止热重载泄漏监听与后台 agent。

成本核算：单次 review 输入 = 末尾 N 条消息（截断到 `maxTranscriptChars`，默认 ~12K 字符）+ skill 清单（几十条 × ≤500 字符）≈ 5-10K token；触发频率 = 每 10 turn 一次。比 Hermes 的全量重放（30K+）便宜。

## 4. Review agent 设计

### 输入（followup 一条消息）

1. **Review prompt**（移植 Hermes `_SKILL_REVIEW_PROMPT` 精髓，见 research §2）：
   - 主动倾向："多数对话至少值得一次小更新，什么都不做不是中性结果"；
   - 正向信号四条：用户纠正（FIRST-CLASS）、工作流纠正、非平凡技巧/修复/绕过、既有 skill 有缺陷 → PATCH IT NOW；
   - 负面清单五条：环境故障、对工具的负面断言、已自愈的暂时错误、一次性任务叙事、未解决的失败；
   - 四级优先序：PATCH 会话内已加载的 → PATCH 既有 umbrella → umbrella 下加 references → 才 CREATE；
   - 命名纪律：class-level，禁止 PR 号/错误串/一次性代号；"名字只对今天的任务有意义就是错的"；
   - memory/skill 分工：流程进 skill；环境/项目事实与用户画像 → memory 双库（v0.5 §12。v0.1–v0.4 阶段此条为"用户画像类本轮不沉淀"）。
2. **既有 skill 清单**：`ctx.skills.snapshot()` 渲染为 `- name: description` 列表（这正是模型在会话里看到的同一份目录，判定"该 patch 谁"的依据）。
3. **疑似相关 skill 全文**（patch 可行性的前提）：runner 从清单中按转写关键词/名称相似度匹配 top-N（默认 3）疑似相关 skill，读取其 SKILL.md 全文注入。patch 动作要求结论里的 `body` 基于目标正文修改，看不到全文就写不出正确的 patch——§2 架构图、本节、§6 守卫三处共享同一次读取（读取时同步计算 `baseHash` 供 writer 做 CAS，见 §6）。
4. **会话转写尾部**：`session.deriveMessages()` 末尾 N 条，超长按 `maxTranscriptChars` 截断（保尾不保头——结论和纠正通常在尾部）。

### 输出协议（fenced JSON）

```json
{ "action": "nothing" | "create" | "patch",
  "skill": "kebab-case-name",          // create/patch 必填
  "description": "≤500 字符",           // create 必填
  "body": "完整 SKILL.md body（不含 frontmatter）",  // create/patch 必填
  "baseHash": "sha256(注入时的目标 SKILL.md 全文)",  // patch 必填——CAS 用（§6），runner 注入 suspects 全文时同步计算并随 prompt 给出
  "baseDescription": "注入时的目标 description 快照", // patch 必填——writer 校验 frontmatter 未被改过
  "rationale": "为什么值得/不值得存",
  "memory": {                          // v0.5 可选字段（§12.3）——缺省/解析失败按 nothing 处理
    "action": "nothing" | "add" | "replace" | "remove",
    "store": "memory" | "user",
    "text": "新条目全文（add/replace 必填）",
    "oldText": "唯一命中一个既有条目的子串（replace/remove 必填）",
    "rationale": "为什么值得记/改/删" } }
```

解析失败 / 非法 action / name 不合 kebab-case → 记日志丢弃（fail-closed）；`memory` 子结论的失败**不连坐** skill 结论，两条通道独立守卫、独立落盘（§12.4）。

### 硬化措施

- `tools.restrict({ allow: [] })`：review agent 无任何工具，纯文本进出；
- 独立 sessionId 命名空间 + `origin: 'subagent'`：不出现在用户会话列表的根层；
- `signal`：全局 dispose / 队列超时（`reviewTimeoutSec` 默认 300）时 abort；
- 不调用 `sessions.flush` 持久化 review 会话，用完即弃（内存态）。

## 5. systemPrompt 触发纪律（辅助，非依赖）

与 v1 不同，**触发不依赖 prompt**。但保留一个 order 51 的轻量 section（名字用 `hermes:loop-aware`，避免与 hermes-prompt 的 `hermes:discipline` 同名冲突——同层同名会抛错，system-prompt/src/index.ts:316-318）：

> 收尾时若发现已加载的 skill 有错/缺步骤，直接用你的工具当场修正它，不要等后台复盘。

这条的作用是让主 agent 具备 Hermes 的"in-session patch"能力（Hermes 的四级优先序第一条）。其余沉淀动作全部交给后台 loop，避免两套纪律打架。

**hermes-prompt 探测（已落地）**：hermes-prompt 原本只注册 `systemPrompt.section`、不暴露任何服务（systemPrompt 服务也没有"查询已注册 section"的 API，隐式探测不可行）。已在 hermes-prompt/src/index.js 的 apply 中补一行 `ctx.provide('hermesPrompt', { version })`（cordis 服务暴露必须用 `ctx.provide`——`ctx.set` 未先 provide 会抛错，vendor/cordis/src/reflect.ts:254-261）。hermes-loop 运行时经 `ctx.get('hermesPrompt', false)` 探测（strict 默认 true，未提供会抛错，必须显式传 false），取到即视为 hermes-prompt 已安装、跳过本 section；取不到则注册。

## 6. Skill 写入路径

- **目标目录**（rank 语义，见实证 §1.7）：
  - 全局经验 → `~/.dsh/skills/<name>/SKILL.md`（rank 400，与 skills-management installedDir 相同，两边都能看到对方的刷新）；
  - ~~workspace 特有经验 → `<projectRoot>/.dsh/skills/<name>/SKILL.md`~~（**2026-08-29 经评审取消**：依赖"cwd 向上找 .git"推导项目根，边界不稳定——非仓库目录、子模块、多根工作区都会导致写错位置或回退，收益不抵复杂度。**统一只写全局** `~/.dsh/skills/`；项目私货由用户手动放项目目录或用 `disable-model-invocation` 管理）；
- **写入格式**：目录 + SKILL.md；frontmatter `name`（kebab-case）+ `description`（非空，建议 ≤500 字符对齐目录渲染截断；Hermes 的 60 字符是它自家索引的限制，dsh 不适用）；body 章节规范 When to Use / Prerequisites / Procedure / Pitfalls / Verification（对齐 Hermes，同时喂给 dsh 的 skill 工具加载习惯）；
- **read-before-write 守卫（两步，缺一不可）**：patch 动作要求 review 输入里包含目标 skill 的当前 body（runner 在构造 prompt 时读取并注入，同步计算 `baseHash`，见 §4 输入第 3 条）；
  - **① CAS 比对**：writer 写入前**再读一次**目标文件，计算 sha256 与结论里的 `baseHash` 比对，不一致（review 期间被改过）→ 拒绝并重排 review；同时校验 `baseDescription` 与当前 frontmatter 一致。写入是插件进程内同步执行的，再读一次即可，无需文件锁；
  - **② 原子写入**：临时文件 + 原子 rename，防并发读到半写入的文件（rename 不解决 ABA 覆盖问题，ABA 由①解决，见 §8.3）；
- **防覆盖**：create 时目标已存在 → 降级为 nothing + 日志（避免静默覆盖用户手写的 skill；合并留给 v3 Curator）；
- **mode 行为**：
  - `auto`：写入目标目录，即刻生效；
  - `approval`：写入 pending 目录，等用户审批（无审批 UI——经 2026-08-29 评审决定不做，批 = 手动把 pending JSON 里的内容落到目标路径，或改用 auto 模式）；
  - `log-only`：**既不写 skill 目录也不写 pending**，review 结论 JSON 仅经 `ctx.logger.info` 输出——用于调试触发阈值与 prompt 质量，观察期默认值建议用它；
- **approval 模式**：写入 pending 目录 `<pendingDir>/<id>.json`（含拟写入的完整文件 + diff）。**不做审批 UI**（2026-08-29 评审决议：Hermes 自身也只有 `/skills approve` 式 CLI 命令而无 GUI，dsh 侧手动处理 pending JSON 已够用）。**pendingDir 解析对齐 skills-management installedDir 的逻辑**（skills-management/src/index.js:516）：`process.env.DSH_HOME ? join(DSH_HOME, 'hermes-loop', 'pending') : join(homedir(), '.dsh', 'hermes-loop', 'pending')`——否则设了 `DSH_HOME` 的用户里 pending 与 skill 会落在两个不同的根下；
- **可见性**：无需任何 invalidate 动作——chokidar watcher ~200ms 后自动失效 registry 缓存，下一 pre-step 重新 snapshot（实证 §1.6/§1.7）。**v1 的开放问题已解决**。唯一例外：watch 被关闭的环境才需要手动失效，运行时探测 `watch` 配置即可。

## 7. 范围与配置

**v1 范围**：skill 沉淀全链路（触发→review→写入→可见）。**不做**：memory 层（dsh 的 memory 机制另行调研——已完成并于 v0.5 立项，见 §12）、FTS 会话回查、Curator、审批 UI。

配置（ctx.settings + zod，对齐 Hermes config_defaults）：

```yaml
hermes-loop:
  enabled: true
  mode: auto              # auto（写入）| approval（进 pending）| log-only（仅日志，不落盘）
  provider: ""            # review agent 模型覆盖（"便宜模型"位），空=跟随默认
  model: ""
  turnInterval: 10        # 每 N 个 completed turn 触发一次
  toolCallInterval: 10    # 同窗口 tool/call 计数的平行触发线
  cooldownMinutes: 30
  maxTranscriptChars: 12000
  reviewTimeoutSec: 300
  catalogDescriptionMax: 500   # 对齐 dsh 目录渲染截断
  # ── Curator（§10，v0.3）──
  curatorEnabled: true
  curatorStaleDays: 30
  curatorArchiveDays: 90
  curatorIntervalHours: 24
  # ── Memory 通道（§12，v0.5）──
  memoryEnabled: true        # MEMORY.md：环境/项目事实、约定、教训
  userProfileEnabled: true   # USER.md：画像/偏好；两开关全关 → 协议退回 skill 单结论
  memoryCharLimit: 2200      # 对齐 Hermes 原版（≈800 tok）
  userCharLimit: 1375        # ≈500 tok
```

## 8. 风险与残余问题

1. **review agent 无工具的检索局限**：它只能看到注入的 skill 清单（name+description），看不到 skill 全文，patch 的内容可能与既有正文脱节。缓解：runner 在构造 prompt 时把"疑似相关 skill（名称/描述与转写关键词匹配）"的全文一并注入。v3 给 review agent 只读工具（`tools.restrict({ allow: ['skill'] })`，dsh 的 skill 工具正好是只读加载器）。
2. **转写截断的偏差**：保尾截断可能丢掉早段的关键踩坑。缓解：阈值触发时窗口本来就是近 10 个 turn；`maxTranscriptChars` 可调；v2 可改为"每个 turn 存增量摘要，review 时拼接"。
3. **多开 profile / 多 worker**：事件是进程内的，每个 dsh 进程各自跑 loop，写同一目录可能并发冲突。**原子 rename 只能防"读到半写入的文件"，防不了两个进程读同一 skill → 各自修改 → 后写覆盖前写的 ABA 问题**——ABA 由 §6 守卫①（写入前重读文件比对 baseHash 的 CAS）解决，rename 负责半写读，两步配合才完整。同 skill 冲突概率低（class-level 命名），CAS 失败走重排 review，v1 接受。
4. **dsh 版本耦合**：`session/event`、`tools.restrict`、watcher 行为都是当前 monorepo 的实现细节，升级需回归（在 README 标注已验证的 dsh 版本）。
5. **skills-management 双 provider 重名仲裁**：它自己的 ntd-skills provider 与 harness 的 user-dsh root 扫同一目录，重名由 registry 按 rank+注册顺序仲裁（skill/src/index.ts:807-811）。hermes-loop 写入的 skill 会被两边同时看到——正常现象，但 UI 上可能出现双条目，v2 验证。

## 9. 分阶段实现计划（v2 修订）

- **v0.1（最小闭环）**：`session/event` 订阅 + 阈值/冷却/排除逻辑（含 perSession abort 链路，§3.6 伪代码）+ review runner（agents.create + restrict + whenIdle + 事件泵，复用 skills-management 的 runShareInProcess 模式）+ JSON 结论解析 + auto 写入 `~/.dsh/skills` + CAS 守卫（§6 两步）+ settings + ctx.effect 生命周期清理。验收：跑 10+ turn 的真实会话，确认 review 触发、skill 落盘、**下一个新会话的 available_skills 目录里出现该 skill**；
- **v0.2（信任与体验）——已完结**：approval 模式 + pending 目录 ✅（~~待审 UI~~ 经评审取消，Hermes 亦无 GUI）；~~疑似相关 skill 全文注入~~ 提前至 v0.1 ✅；order 51 in-session patch 纪律 section ✅（7e151d3）；review 结论回显到来源会话 ✅（`session.append('user/message')` + plugin notice）；~~项目级 skill 目录写入~~ 经评审取消（不稳定，统一写全局）。
- **v2 线追加交付（2026-08-29，均在 v0.3 设计之外提前落地）**：
  - **客户端面板**：conversation.view 第 5 个 tab（c31b510 起）——模式切换、阈值进度条、冷却倒计时、沉淀技能（本对话/本插件子 tab）、复盘总结（status.reviews 聚合，后应用户要求移除 UI 保留 API）；
  - **手动"立即复盘"**：POST /api/review-now + 面板按钮 + review 运行中实时输出预览（d619090/368aac3）；
  - **技能使用统计**：tool/call 按技能计数 + skill-catalog 曝光计数，usage.json 持久化，面板统计卡（d821532）——僵尸识别（曝光多零调用）为 Curator 供数；
  - **可见性治理**：采用原生 frontmatter 键 `disable-model-invocation`（公开契约，docs/subsystems/skills.md）；patch 写入保留未知键（mergeFrontmatter）；skills-management 详情页开关 + 卡片"已隐藏"标记/隐藏按钮；usage 表状态列 + 悬停图例（98beaeb→d5e4040）；
  - **附带修复**：市场库存 6600+ 条不再灌入模型目录（skills-management 49c3a41）；settings 迁移 schemastery + 命名空间合规（token 持久化修复，58e7231/c27bddb）。
- **v0.4.1 审查修复轮（2026-08-30，四路并行审查 → 逐条源码验证 → 修复）**：
  - **P1**：① suspect 的 baseDescription 曾用目录截断值做 CAS 基准——description 超 500 字符的技能永远无法 patch（改从文件全文取完整值）；② usage.json 加载竞态——flush 加 usageReady 门（加载完成前绝不写盘）+ 加载回调改合并语义（计数相加、时间戳取新、curator 记录内存优先）；③ 全局串行队列微任务缺口——三处启动路径改同步直调（running 同调用栈置位）；
  - **P2**：Curator 巡检应用转移前重查当前状态（手动 restore 优先）+ `archive ≥ stale+1` 运行时钳位；dispose 无条件冲洗；activity.jsonl 超 512KB 滚动截断（保留尾 2000 行）；windows 会话状态 7 天淘汰（随每小时定时器）；巡检定时器 1h 一醒（间隔交给 `curatorIntervalHours` 门控）；项目级技能不再进 suspects（writer 只认全局库，注入必然 patch-missing）；description 超长截断而非丢弃整条结论；settings 缺席时的回退 patch 走 `sanitizeSettingsPatch` 校验（非法 mode 不再静默落入 auto 直写）；
  - **客户端**：savePatch 检查 HTTP 状态（失败显示"保存失败"而非假"已保存"）；reviewNow 404/错误有可见反馈；usage 表头修正为"技能"；信号徽标 kind 本地化；usage.rows 缺失防御。
- **v0.3（防碎片化）**：~~疑似相关 skill 全文注入~~（提前至 v0.1 完成）；**Curator 纯代码退休 pass ✅（设计见 §10）**——墙钟差值 + 惰性求值的三态状态机（active↔stale→archived；归档=翻 `disable-model-invocation`，永不删除；纳管事实依据统一为 activity.jsonl 的 write-outcome:created 账本，加载时回填存量）；**信号加速触发 ✅（设计见 §11）**——abort/工具失败突发/纠正词三类信号命中即跳过阈值提前复盘，冷却仍生效，词表面板可改、命中率面板度量。候选新增：**memory 通道 → 已立项为 v0.5，设计见 §12**（dsh 无原生 memory 机制；Hermes 原版 review 本就 memory+skill 合体，触发/守卫全复用；注入通道经 2026-09-01 平台实证改走 `systemPrompt.context()` 动态上下文，优于最初设想的 section 注入）。
- **v0.5（memory 通道，2026-09-01 立项）**：复盘恢复 Hermes 的 memory+skill 合体——双结论协议（§12.3）、`~/.dsh/memory/{MEMORY,USER}.md` 双库、四条写入守卫（§12.4）、`systemPrompt.context()` 快照注入（§12.2）。设计见 §12。落地追加两项：纠正词默认表补入持久化意图词「记住,记忆」（命中即提前复盘，复盘读转写后通常写入记忆库；「总结」刻意不收——太常用会显著抬升复盘频率）；面板记忆卡带只读条目列表（§12.5，不做编辑 API 决议不变）。

## 10. Curator 设计（v0.3 补充，2026-08-29）

> 范围：hermes-loop 自己写入（`created`）的 skill。纯代码状态机，无 LLM pass；Hermes 原版的伞形合并（consolidate）本身就是默认关闭的 opt-in，同样不进本期（见 §10.7）。

### 10.1 原理（对齐 agent/curator.py，分析见 research-hermes.md §6）

复盘回路的哲学是"主动倾向"——每轮尽量沉淀，长此以往必然产生碎片。Curator 是配重的"减法"：按最后使用时间跑三态状态机 `active ↔ stale → archived`，**只归档永不删除**（"Archiving is the maximum destructive action"）。原版参数：stale 30 天 / 归档 90 天 / 巡检间隔 168 小时；pinned 与 cron 引用的技能豁免。

### 10.2 时间问题：墙钟差值 + 惰性求值（与原版的核心差异）

"距最后使用 ≥ N 天"是 `now − lastUsedAt` 的**墙钟差值——时间流逝不依赖进程存活**。必须持久化的只有事件时间戳（v0.2 的 usage.json 已按技能记录 `lastUsedAt`），评估改为惰性触发：

| 触发点 | 作用 |
|---|---|
| usage.json 加载完成后（apply 内） | 主路径：停机期间"到期"的转移在这里补齐 |
| 每次 skill 使用事件 | 用到即复活：stale → active（反正要写统计） |
| 面板"立即巡检"按钮 | POST /api/curator/run，等价 `hermes curator run` |
| setInterval（12h） | 加速器；距上次巡检不足 intervalHours 则跳过。正确性不依赖它 |

残余缺口是**事件覆盖率不是时间正确性**：插件未加载的窗口内发生的 skill 调用看不见，停机期间被用过的技能可能被误判。缓解按成本排序：① anchor 兜底 + 零调用宽限（§10.3 规则 1）；② 归档只是翻 `disable-model-invocation`，破坏性为零且面板一键可恢复；③ （后续可选）加载时经 sessions 服务回读停机窗口内的 tool/call 回填 lastUsedAt——取决于 sessions API 的查询能力，本期不做。

### 10.3 状态机（纯函数，单测覆盖）

**纳管集**：事实依据统一为 **activity.jsonl 的 `write-outcome: created` 审计记录**——"这个 skill 是我们建的"只认账本（沉淀卡的 written 列表也来自同一来源）。登记发生在两处：dispatch 侧 `applyConclusion` 返回 `created` 时（新技能，`patch` 的目标归属不明不纳管）；插件加载时全量回填（`curator-backfill`）——v0.3 上线前的存量技能只存在于账本里，启动时扫账本的 created 记录补登记（文件已被用户手删的跳过，不纳管幽灵）。记录持久化在 usage.json 的 `curator` 节：`skills: { <name>: { createdAt, state, lastRestoredAt? } }`；使用数据（count/lastUsedAt）仍在同文件 `usage` 节，不重复存。

对每个纳管技能（staleCutoff = now − staleDays，archiveCutoff = now − archiveDays）：

```
anchor    = max(usage.lastUsedAt, lastRestoredAt, createdAt)  // 恢复也算一次"活动"
neverUsed = !(usage[name]?.count > 0)
1. neverUsed && anchor > staleCutoff → 不动（"没用过"是证据缺失，不是过时证据；若状态为 stale 则回 active）
2. anchor ≤ archiveCutoff && state ≠ archived → archived
3. anchor ≤ staleCutoff && state = active → stale
4. anchor > staleCutoff && state = stale → active（复活）
5. archived 无自动出口——恢复只能走面板（归档件对模型不可见，不会被调用，没有自愈路径）
```

状态动作：

- **stale**：仅状态标记（面板黄标），文件不动、仍模型可见——先观察一个周期再动手；
- **archived**：翻 SKILL.md frontmatter `disable-model-invocation: true`（复用 skills-management 已验证的 setModelInvocable 语义：false=移除键、其余键原样保留、临时文件+rename 原子写）。宿主 Chokidar 盯着技能根目录，**外部进程的改写也会触发 skills/change 失效**（docs/subsystems/skills.md:81）——无需调用任何 invalidate，与 v0.1 写入新技能立即可见是同一条通路；
- **恢复**：state → active + 移除治理键 + 记 `lastRestoredAt`（把 anchor 提到恢复时刻，防止下一轮巡检立即再归档）；
- 技能文件已不存在（用户手删）→ 移出纳管集。

### 10.4 崩溃安全（对齐原版）

巡检**先**落盘 `lastRunAt`（崩在半路也不会重启后反复重跑，curator.py:1594 同款纪律）→ 逐技能应用（单技能失败不中断整轮）→ 落盘终态 + 一行摘要。usage.json 全程原子写。

### 10.5 配置与 API

```yaml
curatorEnabled: true      # 总开关
curatorStaleDays: 30
curatorArchiveDays: 90
curatorIntervalHours: 24  # 自动巡检的最小间隔；手动按钮不受限
```

- status 快照新增 `curator` 节：`{ enabled, staleDays, archiveDays, lastRunAt, runCount, lastSummary, skills: [{ skill, state, createdAt, useCount, lastUsedAt, modelInvocable }] }`；
- `POST /hermes-loop/api/curator/run` → 立即巡检，返回本次转移报告；
- `POST /hermes-loop/api/curator/restore { name }` → 归档恢复。

### 10.6 面板

使用统计卡之后新增"技能库维护（Curator）"卡：摘要行（上次巡检时间/各状态计数）、"立即巡检"按钮、纳管技能表（状态徽标、调用数、最后使用；archived 行带"恢复"按钮）。

### 10.7 明确不做

- **LLM 伞形合并**（MERGE INTO UMBRELLA / DEMOTE TO references）：原版默认关闭；等纯代码退休跑稳、纳管集出现真实碎片后再评估；
- **tar.gz 全量快照**：原版做快照是因为它有 LLM pass 可以大面积重写文件；我们的归档动作完全可逆（翻键 + 面板恢复），无破坏性，不需要回滚介质；
- **pinned/豁免清单**：纳管集本身就只有自写技能，范围已最小化。

## 11. 信号加速触发（v0.4，2026-08-30）

> 原计划 v0.3 第三项。设计共识（与用户对齐）：触发器求**便宜 + 高召回**，精确性交给复盘 agent 的负面清单兜底——误触发的代价只是一次便宜模型的 nothing；词表不做 AI 自维护（花判断层的钱优化代理层，且自改配置治理味重），真正的"智能"是面板上的命中率度量。

### 三类信号（命中即标记窗口 `st.signal`，一窗口一记）

| 信号 | 事件 | 说明 |
|---|---|---|
| 用户中断（硬） | `turn/end` reason.kind === 'aborted' | 此前只被排除计数，现在反向用作触发理由——按停止键=不满意 |
| 工具失败突发（硬） | `tool/result` 的 `data.message.isError` | 窗口内失败 ≥ `signalToolFailureMin`（默认 3，0=关） |
| 纠正词（软） | `user/message` 且 `source.kind === 'user'` | 内置中英默认词表，settings/面板可整体改写（逗号分隔，失焦保存）；plugin notice / skill-catalog 天然不命中 |

### 结算语义

信号只在 turn 尾结算：加速窗口的下一个 `turn/end(completed)` **跳过 turn/工具阈值**立即进队列；**冷却仍生效**（防刷屏），冷却期内命中的标记保留到冷却结束后的第一个 turn 尾消费。复盘进入 runner 时信号与失败计数一并消费。配置：`signalTriggerEnabled` / `signalToolFailureMin` / `signalCorrectionWords`（settings 命名空间 `hermes-loop`，面板阈值卡可改）。

### 命中率度量（不做自动调节）

review-start 审计事件带 `signal` 字段；status 快照的 `signals` 节聚合近期（activity 尾 60 行）：各类型信号数、信号触发的复盘数、其中产出沉淀的复盘数。词表太宽/太窄由人看数据判断，系统不自调——诚实且可解释。

## 12. Memory 通道（v0.5 补充，2026-09-01）

> 立项动机：Hermes 原版复盘本就 memory+skill 合体（research §1/§2/§4），v0.1 有意砍掉了 memory 半边。补上它不需要任何新触发/队列/审批设施——同一次复盘多出一个结论出口。**2026-09-01 注入通道平台实证**（dsh 0.1.1-rc.2 安装包；v2 写作时引用的 monorepo 已不在本地，以下引用 `node_modules/@deepseek-ai/` 下的编译产物路径与行号）。

### 12.1 定位与分工（对齐 research §2/§4）

> "Memory captures 'who the user is and what the current situation and state of your operations are'; skills capture 'how to do this class of task for this user'."

| 库 | 载体 | 收什么 | 不收什么 |
|---|---|---|---|
| MEMORY.md | `~/.dsh/memory/MEMORY.md` | 环境/项目事实、约定、教训（"npm publish 必须 OTP""web 跑在 19080"） | 流程步骤（→ skill） |
| USER.md | `~/.dsh/memory/USER.md` | 用户画像、偏好、对 agent 行为方式的期望 | 一次性任务偏好 |

"流程 → skill"的分界不变，memory 只接事实与画像。目录尊重 `DSH_HOME`（复用 dshHome()，与 skills/pending 同一套根解析）；条目以 `§ ` 前缀行分隔（Hermes 同款，人可直接读改）。

### 12.2 注入通道：systemPrompt.context() + 会话首冻结（本设计的核心决定）

> **2026-12-24 实施更新（0.3.3，#13）**：DSH 的 runtime-context 快照在任一分区变化时会整份重发，把记忆注册成 `systemPrompt.context()` 会让 `hermes:memory` 随每份快照重复携带（真实 3 轮会话重复 30–35K 字符）。当前实现已改为**每会话在首条 `agent/pre-step` 追加一条 `source.kind = 'hermes-loop:memory'` 的独立 user 消息**，不再注册 `hermes:memory` context 分区；会话首冻结、`memoryEnabled`/`userProfileEnabled`、语言与工作区层语义均保持不变。下方 2026-09-01 的 context 方案保留为历史决策记录。

**通道选 context()（动态运行时上下文）而非 section()，缓存理由是硬的**：section 的 text 渲染进 system prompt——那是每个请求的前缀，任何变更都会打爆整个会话的 prefix cache，所以 system prompt 必须恒定；context 快照则是**追加式消息**（RuntimeContextProjection 以 `user/message`、source.kind=plugin 并入当步消息，agent-loop lib index.js:63-80），位置一旦落定不再移动，追加不伤已缓存前缀。实证：assemble 在每个模型步 preStep 执行（dsh-agent-loop/lib/index.js:492-505），section/context 的 text 均可为函数逐步求值（dsh-system-prompt/lib/index.js:271、278）。

**冻结语义（2026-09-01 用户拍板，对齐 Hermes「下次会话生效」）**：快照文本在**会话第一次 assemble 时**读盘渲染并冻结——assembly 的 `scope` 即 agent 对象（dsh-agent/lib/index.js:384-390 `assembleContextFor` 返回 `{ agent, scope: agent }`），`WeakMap<scope, text>` 以会话为粒度缓存，随 agent 回收自动清理，无手动生命周期。由此：

- **会话内恒定**：模型看到的记忆开局即定格，行为可预期；delta 投影退化为**一会话恰一条**会话首快照消息，之后再无追加；
- **缓存最优**：system prompt 恒定 + 会话首恰一条快照消息，第一步起前缀即稳定，全程最优命中。对比 delta 方案（变更时中途追加一条快照，同样不破前缀缓存，但引入会话内视图变化与一次追加成本），冻结在缓存与可预期性上更严格，代价是变更可见性降级——**复盘写入/手改文件对当前会话不可见，下个会话生效**（回显文案明示）；
- 与 Hermes 的差异只剩通道位置：Hermes 把冻结块拼进 system prompt（所以只能下会话生效，否则打爆缓存）；我们把冻结块放在追加式 context 消息里，即使未来想改回实时语义也只是换 text 函数的求值策略，不动通道。

注册：`ctx.systemPrompt.context({ name: 'hermes:memory', order: 40, text })`。同层同名抛错（dsh-system-prompt/lib/index.js:142-143）——与 §5 的 loop-aware section（order 51、section 通道）不同名不同通道，无冲突。渲染格式：分库小节，库头部含 字符数/上限与条目数（面板用量同源），条目 `§ ` 分隔；**两库全空返回 `''`**（renderContextSections 过滤空文本，快照整体不出现，与会话启动前无记忆的干净状态一致）。

**text 函数绝不允许抛错**——assemble 在每个模型步的关键路径上。读盘/渲染故障时该次快照以空串冻结（宁可空不可错）+ 限频（60s）warn，绝不让一次文件故障打死会话。文件 ≤2KB，会话首读一次，成本可忽略；写入走原子 rename，读者只见旧或新、绝不见半截。快照消息 source.kind=plugin，天然不会被 §3 的触发计数和 §11 的纠正词误捕（kind=user 才计）。

### 12.3 双结论协议（向后兼容）

fenced JSON 增加可选 `memory` 字段（协议见 §4.2；缺字段/解析失败按 nothing 处理，fail-closed；v0.4 的模型与旧 prompt 不受影响）。一次复盘至多一条 memory 结论——Hermes 的 fork 可多轮调用工具，我们是零工具单结论；触发频率（每 10 turn + 信号加速）下单条够用，碎片化真实出现再升数组。`memoryEnabled` 与 `userProfileEnabled` **全关时不注入 memory 问题，协议退回 skill 单结论**（对齐 Hermes"两开关全关 = memory 工具整个消失"）。

**memory 结论按需产出——多数复盘应该是 nothing，不是每次复盘都要写记忆。** 这是与 skill 通道刻意的不对称：skill prompt 保留 Hermes 的主动倾向（"什么都不做不是中性结果"），memory 不给主动倾向——Hermes 原版亦然，其 memory review 的合法出口就是 "Nothing to save."（research §5），代码层也没有"该存未存"的告警。理由：记忆库是小限额的精编清单（2200+1375 字符），平庸条目会挤掉真条目，而漏记几乎零成本——内容若真重要，下轮复盘还会遇到。prompt 写明：没有明确值得记的就省略 memory 字段或置 `action: "nothing"`，不为写而写。

review prompt 增补（恢复 Hermes memory review 原题，research §5）：用户暴露了什么画像/偏好/对你行为方式的期望（→ USER.md）；环境/项目事实、约定、教训（→ MEMORY.md）；流程步骤坑（→ skill，原有规则不动）。限额压力写进 prompt：**库接近上限时优先 replace（合并改写既有条目）或 remove（删过时条目）而非 add**——Hermes 让 fork 当场自合并，我们零工具单结论，用"声明式合并"达到同一效果。

### 12.4 写入守卫

- **执行位置**：memory writer 与 skill writer 同在 §3.6 全局串行队列内顺序执行——插件内无并发，整文件重写天然免 CAS；
- **① 去重**：add 前规范化空白比对，已存在完全相同条目 → 拒绝（Hermes "no duplicate added" 同款）；
- **② 扫描**：条目含不可见 Unicode（U+200B–200F / 202A–202E / 2060–2064 / FEFF）或控制字符（\n\t 除外）→ 拒绝；命中凭据样式（`sk-` 长串、`PRIVATE KEY` 头、`password=` 等）→ 拒绝并 warn。语义级注入/外泄判断仍交给 prompt 负面清单——代码只拦便宜的；
- **③ 限额**：写入后总字符超 `memoryCharLimit`/`userCharLimit` → **只拒 memory 结论，不连坐 skill 结论**；拒绝经回显与面板可见，等用户剪枝或下轮 replace/remove；
- **④ 定位**：replace/remove 的 oldText 必须恰好命中一个条目，0 或 ≥2 命中 → 拒绝（防误删）；
- **写入**：读当前文件 → 整文件重排 → atomicWrite（复用 §6 原子写）。用户手改由"写入前重读"自愈；多进程并发残险同 §8.3，接受；
- **mode**：`auto` 直接落盘；`approval` 并入 pending JSON，人工批 = 把 text 手动加进对应文件（一条一行，远轻于批整个 SKILL.md）；`log-only` 只日志；
- **审计与回显**：activity.jsonl 记 `memory-outcome`（store/action/chars，账本纪律对齐 §10.3）；既有 review 回显行追加 memory 摘要（如 "🧠 memory +1（1204/2200）"）。

### 12.5 状态与面板

- status 快照新增 `memory` 节：`{ stores: { memory: { chars, limit, entries, items, lastWriteAt }, user: { … } }, lastOutcome }`——`items` 是只读条目原文（≤40 条截断），`entries` 仍是计数；数据来自注入函数的同一份进程内缓存，零额外 IO；
- 面板"记忆"卡：两库用量条（chars/limit）、条目数、最近写入、**只读条目列表**（"查看条目"折叠展开，解决"现在记了些什么"的面板内可见性）；**增删改仍走手改文件**——不做编辑 API 的决议不变，文件即界面，与"手改 SKILL.md"同哲学；
- 不做 `/journey` 式时间线：单库 ≤2200 字符，肉眼可管。

### 12.6 明确不做与残余问题

- **无 read 工具、无检索**：记忆全量注入（上限 2200+1375 字符），装不下的历史交给 FTS 会话回查（仍在 v1 不做清单，另行立项）；
- **外部记忆 provider（Mem0/Honcho 等 8 家）**：dsh 无 provider 插槽，等真实需求；
- **长会话快照堆积**：~~每次变更追加一条快照消息~~ 已随会话首冻结语义消失——一会话恰一条开局快照，此后零追加；
- **runtimeContextSuppressed**：任何插件注册 suppressor 会整体关闭动态上下文（含本通道与时间上下文）——宿主级行为，不在插件侧防御；
- **会话内写入不可见**：冻结语义的固有代价（对齐 Hermes）——当前会话模型看到的记忆开局定格；紧急修正可让模型直接用文件工具读 `~/.dsh/memory/`，或重启会话；
- **单结论单 op**：v0.5 简化；出现真实碎片化后升数组或仿 §10 加纯代码 Curator pass。

## 13. 工作区记忆（v0.6 补充，2026-10-08）

**动机**：MEMORY.md 的既定职责就是"环境/项目事实、约定、教训"，但 v0.5 只有一份全局库——所有项目的事实挤在 2200 字符里互相挤占，且 A 项目的端口约定会注入 B 项目的会话。对照 Claude Code 的 per-project 自动记忆（`~/.claude/projects/<slug>/memory/MEMORY.md`），把项目事实沉到工作区级库。

### 13.1 与 2026-08-29「项目级写入」否决决议的关系

那次否决的是**往项目目录里写**（`<projectRoot>/.dsh/skills/`），痛点是"cwd 向上找 .git"推导项目根不稳定（非仓库目录、子模块、多根工作区都会写错位置）。本节方案是**往 `~/.dsh` 下写、仅用 cwd 给目录命名**——不推导项目根，cwd 字符串本身就是权威输入（宿主在会话创建时校验必须为绝对路径，dsh-session/lib/index.js:1044-1046），永远可写、永远在本插件管辖范围内。命名错了代价只是记忆放错桶，不是往用户项目里乱写文件。原决议不构成阻碍；git 根归并（同仓库子目录/worktree 共享记忆，Claude Code 现版行为）列为候选增强，不做进 v0.6。

### 13.2 目录与 slug

- 布局：`~/.dsh/memory/workspaces/<slug>/MEMORY.md`（尊重 `DSH_HOME`，与全局库同树根）。全局双库原地保留，免迁移。
- slug：纯 cwd 清洗，`cwd.replace(/[/\\:]/g, '-')`（Claude Code 同款，如 `/Users/mac/proj` → `-Users-mac-proj`）；超 128 字符截断并接 sha256(cwd) 前 8 位防碰撞。slug 不可逆（路径里的 `-` 与分隔符都折成 `-`），所以工作区文件标题下写一行 `<!-- cwd: /abs/path -->` 自描述（`§ ` 解析天然忽略它），面板与人工编辑都读得到真实路径。
- 无 cwd 的会话（header 缺 cwd）：不产出不注入工作区层，行为与 v0.5 完全一致。

### 13.3 分层语义（对齐 Claude Code 分层注入）

- `USER.md` **恒全局**——画像是人的属性，不是项目的；
- `MEMORY.md` 两层并存：全局层放跨项目约定，工作区层放本项目事实；两层**拼接注入**而非覆盖；
- 复盘协议给 memory 结论加**可选** `scope: "project" | "global"` 字段（仅 store="memory" 有效，store="user" 恒全局并抹除 scope）：`project` 写工作区库，缺席/`global` 写全局库——**缺省全局**，v0.5 的旧结论与旧 prompt 行为逐字不变（向后兼容）；
- prompt 增补（随 memory 段常开，无独立开关）：只适用当前项目的事实/约定 → `"scope": "project"`；跨项目通用约定 → 省略 scope 或 `"global"`；落哪层由复盘 agent 按结论自行判断；
- 限额：工作区库独立享受 `memoryCharLimit`（每库 2200）——等于按项目扩容，顺带缓解全局库挤占。

### 13.4 链路改动点

- **写入侧**：复盘 runner 已有 `session.header.cwd`（§4 输入 2 同款）。结论 `scope==="project"` 且 cwd 已知 → 目标目录换 `workspaces/<slug>/`；四条写入守卫（§12.4）逐字复用，零改动。cwd 缺席时 `project` 结论**回退全局库**（fail-open 保数据，不丢结论）。pending JSON 的 `memoryDir` 记实际目标目录并增记 `cwd`。
- **注入侧**：`hermes:memory` 的 text 函数在会话首冻结时从 `scope.session.header.cwd`（assemble 的 scope 即 agent 对象，dsh-agent dispatch.js `assembleContextFor` 返回 `{ agent, scope: agent }`；`agent.session` 是公开字段）推导 slug，追加渲染工作区小节（标题带 cwd 标注）；读盘故障同 §12.2 容错为空。冻结语义、缓存论证、空快照过滤全部不变。
- **复盘输入**：§12.3 的"当前记忆条目"块追加工作区库小节（`### MEMORY（工作区）`），oldText 唯一定位按结论 scope 选库——review agent 同时看到两层才能正确 replace/remove 既有条目。
- **i18n parity**：`renderMemoryContext` 的工作区层走可选第四参（缺席时与上游逐字一致，parity 断言不动）；`reviewPrompt` 的两行 scope 文案随 memory 段常开，zh parity 沿用"剥离有意新增行后逐字比对"的既有先例（zh 指令行同款），en 侧全量 pin 直接更新；新文案的 zh/en 键对偶与纯 ASCII 纪律由新断言钉住。
- **面板**：status 的 `memory` 节新增 `workspaces: [{ slug, cwd, chars, limit, entries, items }]`（枚举 `workspaces/*`，上限 50 个，cwd 读文件头注释）；客户端 bundle 本仓库无源码，UI 展示留给后续，状态接口先行。

### 13.5 配置

**无独立开关，常开**（2026-10-09 用户拍板）：落全局还是落工作区由复盘 agent 经结论的 `scope` 字段自行判断，不需要用户决策。`memoryEnabled` 仍是总闸——它关掉时全局 MEMORY 层与工作区层一起关闭（工作区层只是 MEMORY 库的分层，不是第三条通道）。

### 13.6 明确不做与边界

- **不做 git 根归并**：同仓库子目录/不同 worktree 各自成桶；符号链接的不同路径写法亦分桶（Claude Code 同样如此）。真痛了再加，目录 rename 即迁移；
- **不做 topic 文件拆分**（Claude 的 MEMORY.md 索引 + 按需 topic 文件）：单库 2200 字符量级用不上；
- **不做自动迁移**：v0.5 全局库里的存量项目事实原地保留为全局层，用户可手动把行挪进对应工作区文件；
- **工作区库永不被 Curator 纳管**：Curator 只管 skill（disable-model-invocation 那套），记忆库无归档概念；
- **会话内 cwd 变更**：冻结在会话首，与 §12.2 语义一致，不跟踪。
