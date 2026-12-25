# @weibaohui/hermes-loop

[![DSH plugin](https://img.shields.io/badge/dsh-plugin-green)](https://github.com/topics/dsh-plugin)
[![npm version](https://img.shields.io/npm/v/@weibaohui/hermes-loop)](https://www.npmjs.com/package/@weibaohui/hermes-loop)

**自动复盘插件**：对话收尾后自动复盘，把有价值的经验蒸馏成可复用的技能（skill），把值得长期记住的事实与偏好写入跨会话记忆。

![Hermes Loop：会话内复盘面板与技能治理](https://cdn.jsdelivr.net/gh/weibaohui/hermes-loop@main/docs/demo.gif)

## 核心功能

- **自动复盘**：对话达到阈值（默认 10 轮或 10 次工具调用）且过了冷却期，自动触发一次复盘；结论回显到来源会话
- **经验 → 技能**：复盘产出的经验自动写成 skill 存入技能库，模型之后可以直接调用
- **信号加速触发**：用户中断、工具连续失败、纠正词命中时跳过阈值提前复盘；纠正词可在面板自定义，命中率有统计
- **手动「立即复盘」**：面板一键触发，运行过程实时可见
- **三种模式**：自动写入 / 写入前需审批 / 仅记录不写入，设置面板即时切换
- **技能治理**：技能使用统计、僵尸技能识别；Curator 自动维护技能库（活跃 → 归档 → 可恢复，永不直接删除）
- **跨会话记忆**：复盘按需把环境/项目事实、约定教训写入 `~/.dsh/memory/MEMORY.md`，把用户画像与偏好写入 `USER.md`（对齐 Hermes 的记忆分层）；记忆全文以会话首冻结方式注入每个对话，写入或手改后下个会话生效。按需产出——多数复盘不产生记忆，不为写而写
- **工作区记忆**（v0.6，参考 Claude Code 的 per-project 记忆）：复盘自动判断归属——只适用当前项目的事实（端口、路径、项目特有约定）写入 `~/.dsh/memory/workspaces/<工作区>/MEMORY.md`，跨项目通用约定进全局库，用户画像恒全局；两层拼接注入，每层独立 2200 字符配额。无开关，常开

## 安装

```bash
dsh plugin --profile web add @weibaohui/hermes-loop -w
```

装完重启 `dsh web` 即生效。

## 使用

1. 打开 Web UI → **设置页 → hermes-loop** 面板
2. 默认自动模式即可工作；想更稳妥可切换为「审批」模式（复盘写入前需你确认）
3. 触发阈值、冷却时间、纠正词表均可在面板调整
4. 复盘产出的技能进入技能库后，模型通过 `skill` 工具直接使用；使用统计与归档管理也在面板里
5. 沉淀记录、使用统计与 Curator 表里的技能名后都有「查看」按钮，弹窗直接看 SKILL.md 内容（Markdown 渲染；项目级技能也能看）
6. 记忆条目在面板查看用量与内容；增删改直接编辑 `~/.dsh/memory/MEMORY.md` / `USER.md`（全局层）或 `~/.dsh/memory/workspaces/<工作区>/MEMORY.md`（工作区层），一行一条、`§ ` 开头，下个会话生效

## 联系我 :飞书群

![link](https://foruda.gitee.com/images/1774880015525784725/4fd67005_77493.png "link")

## 版本兼容性

本插件与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`@deepseek-ai/dsh`）的版本对应关系：

| 插件版本 | 适配 dsh 版本 | 验证结果 | 验证日期 | 备注 |
|---------|--------------|---------|---------|------|
| 0.3.4 | 0.3.0-rc.4 / 0.3.0-rc.5 | ✅ 通过 | 2026-12-25 | 当前版本；修复 #17：复盘回显 `source.kind` 从 v3 废弃字面量 `plugin` 改为 `plugin:hermes-loop`，并在 append 前按 v4 持久化同口径预检（非空且 !== `plugin`），避免一条非法通知锁死来源会话；新增真实 v4 校验回归测试与变异验证 |
| 0.3.3 | 0.2.2-rc.5 / 0.3.0-rc.4 / 0.3.0-rc.5 | ✅ 全部通过 | 2026-12-24 | 真实 Cordis 配置解析（volatile Config 解引用）、`agent/pre-step` 3 轮记忆只注入一次、宿主 Session 消息校验均通过；修复 #10（Profile/YAML 配置被忽略）、#11（followup 显式 role 回归）、#12（中文口令/JWT 扫描 + 技能名二次校验）、#13（memory 随 runtime-context 重复注入） |
| 0.1.17 | 0.2.0-rc.2 | — | — | 复盘 prompt / 记忆快照 / 收尾沉淀段跟随 DSH 语言设置（`locale.preference`），不重启切换即生效；e2e 测试清理竞态修复 |
| 0.1.16 | 0.1.7-rc.2 | — | — | 修复降级路径 Config 导出 null——宿主 settings schema() 不排除 null，会炸 settings.describe() 拖垮整份设置文档（同 dsh-continue#4） |
| 0.1.13 | 0.1.7-rc.2 | — | — | 修复宿主将 volatile 字段物化为 {} 导致的设置毒化（saneConfigValues 清洗 + 移除 Config 兼容字符串字段） |
| 0.1.12 | 0.1.7-rc.2 | — | — | 适配 0.1.7 settings 模型（导出 volatile `Config`，`ctx.settings.update` 持久化），面板改动重启不再丢失 |
| 0.1.11 | 0.1.7-rc.2 | — | — | 面板改动只在本次运行内生效（0.1.7 移除了 `ctx.settings.register`），重启还原 |

> **发版约定**：每次发布新版本时，请在上表追加一行，记录该插件版本实际验证所用的 `@deepseek-ai/dsh` 版本。`package.json` 的 `engines.dsh` 声明最低支持版本；本表记录实际验证版本，二者配合使用。
