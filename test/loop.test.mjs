import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, mkdir, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { assertReleasedV4Relationships } from '@deepseek-ai/dsh-session-format-v3-to-v4'

// 测试全程把 DSH_HOME 指向临时目录：插件的 activity.jsonl 审计日志与全局
// skill 目录都按 $DSH_HOME 解析，否则会污染真实 ~/.dsh。
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'hermes-loop-tests-'))

// The optional integration test uses the explicitly selected host's built session module.
const hostSessionModule = process.env.DSH_SESSION_MODULE

const require = createRequire(import.meta.url)
const plugin = require('../src/index.js')
const {
  reasonKind, contentToText, renderTranscript, rankSuspects, parseConclusion,
  sha256, buildSkillMd, mergeFrontmatter, applyConclusion, descriptionOf, stripFrontmatter, DEFAULTS,
  saneConfigValues, Config,
  NOTICE_SOURCE_KIND, MEMORY_MESSAGE_KIND, isValidV4SourceKind,
} = plugin.__internals

const V4_KNOWN_EVENT_TYPES = new Set(['user/message'])

/** Run the host's real v4 relationship/source validation over one user/message event. */
function assertV4ValidUserMessage(data) {
  assertReleasedV4Relationships({
    header: { id: 'notice-v4-check', sessionFormatVersion: 4, createdAt: 1 },
    inheritedEventCount: 0,
    events: [{ type: 'user/message', seq: 4, time: 1, surfaceOp: 'append', data }],
  }, V4_KNOWN_EVENT_TYPES)
}

// ── v4 source admission (issue #17) ─────────────────────────────────────

test('issue #17: isValidV4SourceKind matches v4 admission (nonempty string, never plugin)', () => {
  assert.equal(isValidV4SourceKind(NOTICE_SOURCE_KIND), true)
  assert.equal(isValidV4SourceKind(MEMORY_MESSAGE_KIND), true)
  assert.equal(isValidV4SourceKind('plugin:hermes-loop'), true)
  assert.equal(isValidV4SourceKind('user'), true)
  assert.equal(isValidV4SourceKind('plugin'), false)
  assert.equal(isValidV4SourceKind(''), false)
  assert.equal(isValidV4SourceKind(undefined), false)
  assert.equal(isValidV4SourceKind(42), false)
})

test('issue #17: the test v4 validator rejects the retired plugin literal (mutation guard)', () => {
  assert.doesNotThrow(() => assertV4ValidUserMessage({
    id: 'notice-ok',
    role: 'user',
    content: [{ type: 'text', text: 'hi' }],
    source: { kind: 'plugin:hermes-loop', plugin: 'hermes-loop', form: 'notice', summary: 'hi' },
  }))
  assert.throws(() => assertV4ValidUserMessage({
    id: 'notice-bad',
    role: 'user',
    content: [{ type: 'text', text: 'hi' }],
    source: { kind: 'plugin', plugin: 'hermes-loop', form: 'notice', summary: 'hi' },
  }), /format v4 message requires a producer-owned source kind/)
})

// ── reasonKind ──────────────────────────────────────────────────────────

test('reasonKind unwraps the {kind} payload and tolerates bare strings', () => {
  assert.equal(reasonKind({ kind: 'completed' }), 'completed')
  assert.equal(reasonKind({ kind: 'aborted' }), 'aborted')
  assert.equal(reasonKind('completed'), 'completed')
  assert.equal(reasonKind(undefined), undefined)
  assert.equal(reasonKind(42), undefined)
})

// ── contentToText / renderTranscript ────────────────────────────────────

test('contentToText extracts text blocks and names tool calls', () => {
  assert.equal(contentToText('plain'), 'plain')
  assert.equal(contentToText([{ type: 'text', text: 'a' }, { type: 'tool_call', name: 'read' }, { type: 'thinking', text: 'skip' }]), 'a\n[tool read]')
  assert.equal(contentToText({ text: 'obj' }), 'obj')
  assert.equal(contentToText(undefined), '')
})

test('renderTranscript keeps the tail and skips empty messages', () => {
  const messages = [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: [] },
    { role: 'user', content: 'second' },
  ]
  const out = renderTranscript(messages, { maxChars: 10_000, maxMessages: 2 })
  assert.match(out, /### user\nsecond/)
  assert.doesNotMatch(out, /first/) // beyond the tail window
  const tiny = renderTranscript([{ role: 'user', content: 'x'.repeat(500) }], { maxChars: 100, maxMessages: 40 })
  assert.ok(tiny.length <= 100 + '…（早段已按保尾策略截断）\n'.length)
  assert.match(tiny, /早段已按保尾策略截断/)
})

// ── rankSuspects ────────────────────────────────────────────────────────

test('rankSuspects scores name hits above description hits and handles CJK', () => {
  const catalog = [
    { name: 'rust-daily', description: 'daily rust workflow' },
    { name: 'unrelated-skill', description: 'something else entirely' },
    { name: 'deploy-flow', description: '部署流程与回滚步骤' },
  ]
  const transcript = 'we ran the deploy-flow today and had to rollback. 部署流程 worked'
  const ranked = rankSuspects(catalog, transcript)
  assert.equal(ranked[0].name, 'deploy-flow')
  assert.ok(ranked.some((s) => s.name === 'rust-daily') === false) // no hit at all
})

// ── parseConclusion ─────────────────────────────────────────────────────

test('parseConclusion accepts a fenced create conclusion', () => {
  const text = '前置说明\n```json\n{ "action": "create", "skill": "my-skill", "description": "d", "body": "# hi", "rationale": "r" }\n```'
  const c = parseConclusion(text)
  assert.equal(c.action, 'create')
  assert.equal(c.skill, 'my-skill')
  assert.equal(c.body, '# hi')
})

test('parseConclusion accepts patch only with baseHash (CAS input)', () => {
  const good = parseConclusion('{"action":"patch","skill":"a-b","body":"x","baseHash":"deadbeef","baseDescription":"d"}')
  assert.equal(good.action, 'patch')
  assert.equal(good.baseHash, 'deadbeef')
  assert.equal(parseConclusion('{"action":"patch","skill":"a-b","body":"x"}'), undefined)
})

test('parseConclusion fail-closes on junk: bad action, bad name, empty body, non-JSON', () => {
  assert.equal(parseConclusion('{"action":"delete","skill":"a"}'), undefined)
  assert.equal(parseConclusion('{"action":"create","skill":"Bad_Name","description":"d","body":"b"}'), undefined)
  assert.equal(parseConclusion('{"action":"create","skill":"a","description":"","body":"b"}'), undefined)
  assert.equal(parseConclusion('{"action":"create","skill":"a","description":"d","body":""}'), undefined)
  assert.equal(parseConclusion('not json at all'), undefined)
  assert.equal(parseConclusion('{"action":"nothing"}').action, 'nothing')
})

test('parseConclusion survives inner code fences in body (issue #6): lazy fence truncation no longer drops the conclusion', () => {
  // skill body 带三反引号代码块 → 旧版懒匹配在第一个内层围栏处截断 JSON，
  // JSON.parse 抛 Unterminated string → 整条结论被丢弃（action: 'unparseable'）
  const body = '# T\n\n```bash\nnpm run build\n```\n\n## Procedure\ndo it'
  const text = '```json\n' + JSON.stringify({ action: 'create', skill: 'a-b', description: 'd', body, rationale: 'r' }) + '\n```'
  const c = parseConclusion(text)
  assert.equal(c.action, 'create', 'conclusion with inner fences must survive')
  assert.equal(c.body, body, 'body must round-trip verbatim, not stop at the first inner fence')
})

test('parseConclusion accepts body fenced with four backticks (prompt-side mitigation path)', () => {
  const body = '# T\n\n````bash\nnpm run build\n````\n'
  const text = '```json\n' + JSON.stringify({ action: 'create', skill: 'a-b', description: 'd', body, rationale: 'r' }) + '\n```'
  const c = parseConclusion(text)
  assert.equal(c.action, 'create')
  assert.equal(c.body, body)
})

test('extractFencedJson fallback stays fail-closed when no candidate parses (issue #6 behavior pin)', () => {
  // 围栏里是坏 JSON、别处没有大括号 → 全部候选解析失败 → 返回首个候选 → parseConclusion 照旧 undefined
  assert.equal(parseConclusion('```json\n{broken\n```'), undefined)
  // 前置说明 + 围栏坏 JSON + 后置无大括号文本 → 同样 fail-closed，不抛异常
  assert.equal(parseConclusion('前置说明\n```json\n{"action": }\n```\n尾部说明'), undefined)
})

test('extractFencedJson brace-span candidate rescues fenced-but-broken output with valid braces after it', () => {
  // 围栏候选坏（无大括号的碎片）但其后大括号区间完整 → 第三候选兜住
  // （新旧行为分界：旧版围栏命中即返回 lazy[1]，这条直接 undefined）
  const body = 'code:\n```\nx\n```'
  const inner = JSON.stringify({ action: 'patch', skill: 'a-b', body, baseHash: 'h1' })
  const text = '```json\noops\n```\n' + inner
  const c = parseConclusion(text)
  assert.equal(c.action, 'patch')
  assert.equal(c.baseHash, 'h1')
  assert.equal(c.body, body)
})

// ── buildSkillMd / descriptionOf ────────────────────────────────────────

test('buildSkillMd emits valid frontmatter and descriptionOf round-trips it', () => {
  const content = buildSkillMd('my-skill', 'does things', '## When to Use\nbody text\n')
  assert.match(content, /^---\n/)
  assert.equal(descriptionOf(content), 'does things')
  const quoted = buildSkillMd('my-skill', 'has "quotes" and\nnewline', 'b')
  assert.equal(descriptionOf(quoted), 'has "quotes" and newline')
})

test('stripFrontmatter returns the body and passes plain content through', () => {
  // 面板「查看」弹窗的正文来源：frontmatter 单独展示（description），正文进
  // Markdown 渲染——YAML 头再出现一份是噪音。
  const withMeta = buildSkillMd('my-skill', 'does things', '## Body\n\ntext\n')
  assert.equal(stripFrontmatter(withMeta), '## Body\n\ntext\n')
  // 无 frontmatter（或首行缩进破坏了定界符）→ 原样返回
  assert.equal(stripFrontmatter('plain body\n'), 'plain body\n')
  assert.equal(stripFrontmatter(''), '')
  assert.equal(stripFrontmatter(undefined), '')
  // frontmatter 未闭合 → 整体视为正文，绝不吞半个文件
  assert.equal(stripFrontmatter('---\nname: x\nno closer\n'), '---\nname: x\nno closer\n')
})

// ── applyConclusion (real filesystem, temp globalDir) ───────────────────

async function tempGlobalDir() {
  return mkdtemp(join(tmpdir(), 'hermes-loop-test-'))
}

test('applyConclusion: create writes atomically; conflict refuses to overwrite', async () => {
  const dir = await tempGlobalDir()
  try {
    const out = await applyConclusion(
      { action: 'create', skill: 'new-skill', description: 'd1', body: 'body v1' },
      { globalDir: dir })
    assert.equal(out.result, 'created')
    const written = await readFile(join(dir, 'new-skill', 'SKILL.md'), 'utf8')
    assert.match(written, /^---\nname: /)
    assert.match(written, /body v1/)
    // no temp leftovers
    const entries = await readdir(join(dir, 'new-skill'))
    assert.deepEqual(entries, ['SKILL.md'])
    const conflict = await applyConclusion(
      { action: 'create', skill: 'new-skill', description: 'd2', body: 'body v2' },
      { globalDir: dir })
    assert.equal(conflict.result, 'create-conflict')
    assert.match(await readFile(join(dir, 'new-skill', 'SKILL.md'), 'utf8'), /body v1/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('applyConclusion: patch passes CAS when unchanged, fails when file drifted', async () => {
  const dir = await tempGlobalDir()
  try {
    await mkdir(join(dir, 'p-skill'), { recursive: true })
    const original = '---\nname: "p-skill"\ndescription: "orig"\n---\n\nbody v1\n'
    await writeFile(join(dir, 'p-skill', 'SKILL.md'), original)
    const baseHash = sha256(original)
    const ok = await applyConclusion(
      { action: 'patch', skill: 'p-skill', body: 'body v2', baseHash, baseDescription: 'orig' },
      { globalDir: dir })
    assert.equal(ok.result, 'patched')
    const after = await readFile(join(dir, 'p-skill', 'SKILL.md'), 'utf8')
    assert.match(after, /body v2/)
    assert.match(after, /description: "orig"/) // description preserved through patch

    const drifted = await applyConclusion(
      { action: 'patch', skill: 'p-skill', body: 'body v3', baseHash, baseDescription: 'orig' },
      { globalDir: dir })
    assert.equal(drifted.result, 'cas-conflict')

    const missing = await applyConclusion(
      { action: 'patch', skill: 'ghost-skill', body: 'x', baseHash: 'aa' },
      { globalDir: dir })
    assert.equal(missing.result, 'patch-missing')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('issue #12: applyConclusion rejects traversal and reserved device names before writing', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'hermes-loop-guard-'))
  const dir = join(parent, 'skills')
  await mkdir(dir, { recursive: true })
  try {
    for (const [skill, expected] of [
      ['../escaped-skill', 'invalid-name'],
      ['Bad Name', 'invalid-name'],
      ['name_with_underscore', 'invalid-name'],
      ['con', 'reserved-name'],
      ['com1', 'reserved-name'],
      ['lpt9', 'reserved-name'],
      ['nul', 'reserved-name'],
      ['aux', 'reserved-name'],
      ['prn', 'reserved-name'],
      ['CON', 'invalid-name'],
    ]) {
      const out = await applyConclusion(
        { action: 'create', skill, description: 'd', body: 'b' },
        { globalDir: dir })
      assert.equal(out.result, expected, `skill ${JSON.stringify(skill)}`)
    }
    assert.deepEqual(await readdir(parent), ['skills'], 'no path escaped globalDir and no reserved directory was created')
    assert.deepEqual(await readdir(dir), [], 'no guarded skill directory was created')

    const patchOut = await applyConclusion(
      { action: 'patch', skill: '../escaped-skill', body: 'b', baseHash: 'h' },
      { globalDir: dir })
    assert.equal(patchOut.result, 'invalid-name', 'patch path is guarded too')

    const good = await applyConclusion(
      { action: 'create', skill: 'safe-skill', description: 'd', body: 'b' },
      { globalDir: dir })
    assert.equal(good.result, 'created', 'valid skill creation is unaffected')
  } finally { await rm(parent, { recursive: true, force: true }) }
})

// ── end-to-end through apply(): fake services drive a full review ───────

function fakeServices(conclusionText) {
  const created = []
  const agent = {
    session: {
      seq: 0,
      events: [{ seq: 1, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: conclusionText }] } } }],
    },
    followup(message) { created.push(message) },
    whenIdle: async () => {},
    cancel() {},
  }
  return {
    created,
    agents: { create: async (opts) => { created.push(opts); return { agent, dispose: async () => {} } } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'prov', model: 'mdl' }) },
  }
}

function setupPlugin(config, services) {
  const handlers = new Map()
  const cleanups = []
  const infos = []
  const warns = []
  const routes = []
  const ctx = {
    logger: { info: (m) => infos.push(String(m)), warn: (m) => warns.push(String(m)) },
    // 信任栅栏：默认按旧宿主放行（undefined）；用例可覆盖 services.connection
    connection: { requestRejection: () => undefined },
    on: (name, fn) => {
      const list = handlers.get(name) || []
      list.push(fn)
      handlers.set(name, list)
      return () => { handlers.set(name, (handlers.get(name) || []).filter((h) => h !== fn)) }
    },
    effect: (fn) => { cleanups.push(fn()) },
    skills: { snapshot: async () => ({ skills: [{ name: 'known-skill', description: 'a known skill about deploys', invocation: { modelInvocable: true } }], complete: true }) },
    // 静态注入契约：服务直接挂在 ctx 上；settings 缺席时走 config+defaults 回退
    settings: undefined,
    ...services,
  }
  // 宿主面动态注入 webServer（skills-management share-services 同款，已验证可用）
  const calls = ctx.inject ? [...ctx.inject] : []
  ctx.inject = (deps, cb) => {
    calls.push(deps)
    if (deps.includes('webServer')) cb({ webServer: { register: (route) => routes.push(route) } })
  }
  plugin.apply(ctx, config)
  const fire = (session, event) => {
    for (const h of handlers.get('session/event') || []) h(session, event)
  }
  const preStep = async (payload, fallback = { kind: 'enter', messages: [] }) => {
    const list = handlers.get('agent/pre-step') || []
    const invoke = (index) => {
      if (index >= list.length) return Promise.resolve(typeof fallback === 'function' ? fallback() : fallback)
      return Promise.resolve(list[index](payload, () => invoke(index + 1)))
    }
    return invoke(0)
  }
  return {
    fire, preStep, handlers, infos, warns, cleanups, routes,
  }
}

async function waitUntil(predicate, timeoutMs = 1500) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return false
}

function claimUser(id = 'claim-1') {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `claim ${id}` }] }
}

async function preStepMemory(t, session, agent = { session }, id = 'claim-1') {
  const claimed = [claimUser(id)]
  const decision = await t.preStep(
    { agent, messages: claimed, turn: 1, step: 1, signal: new AbortController().signal },
    () => ({ kind: 'enter', messages: claimed }),
  )
  return decision.messages.filter((message) => message.source && message.source.kind === 'hermes-loop:memory')
}

const completedTurn = { type: 'turn/end', data: { reason: { kind: 'completed' } } }

async function captureReviewMessages() {
  const messages = []
  const errors = []
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  const originalCreate = services.agents.create
  services.agents.create = async (opts) => {
    const handle = await originalCreate(opts)
    handle.agent.followup = (message) => {
      messages.push(message)
      try {
        assert.equal(typeof message.id, 'string', 'followup id must be a string')
        assert.ok(message.id.length > 0, 'followup id must be nonempty')
        assert.equal(message.role, 'user')
        assert.deepEqual(message.source, { kind: 'user' })
        assert.ok(message.content[0].text.includes('contract input'))
      } catch (error) { errors.push(error); throw error }
    }
    return handle
  }
  const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, services)
  for (const id of ['contract-one', 'contract-two']) {
    t.fire({ id, header: {}, deriveMessages: () => [{ role: 'user', content: 'contract input' }] }, completedTurn)
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.equal(messages.length, 2)
  if (errors.length) throw errors[0]
  assert.notEqual(messages[0].id, messages[1].id)
  return messages
}

test('issue #11: review followup supplies explicit user role and identified messages', async () => {
  await captureReviewMessages()
})

test('issue #10: saneConfigValues unwraps volatile config refs and drops polluted {} placeholders', () => {
  assert.deepEqual(saneConfigValues({
    enabled: { get: () => false },
    mode: { get: () => 'approval' },
    turnInterval: { get: () => 3 },
    memoryEnabled: { get: () => false },
    cooldownMinutes: {},
    provider: undefined,
  }, DEFAULTS), { enabled: false, mode: 'approval', turnInterval: 3, memoryEnabled: false })

  const validated = Config({ mode: 'approval', turnInterval: 2, cooldownMinutes: 0, memoryEnabled: false })
  assert.match(JSON.stringify(validated), /"mode":\{\}/, 'real Config output is volatile refs whose JSON form is {}')
  const resolved = saneConfigValues(validated, DEFAULTS)
  assert.equal(resolved.mode, 'approval')
  assert.equal(resolved.turnInterval, 2)
  assert.equal(resolved.cooldownMinutes, 0)
  assert.equal(resolved.memoryEnabled, false)
  assert.equal(resolved.enabled, true)
  assert.ok(Object.values(resolved).every((value) => typeof value !== 'object'), 'no volatile refs leak into effective config')
})

test('issue #10: apply reads resolved volatile profile config instead of running on DEFAULTS', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-config-ref-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const conclusion = JSON.stringify({ action: 'create', skill: 'profile-config-skill', description: 'd', body: 'b' })
    const resolvedConfig = Config({ mode: 'approval', turnInterval: 2, cooldownMinutes: 0 })
    assert.match(JSON.stringify(resolvedConfig), /"mode":\{\}/, 'guards against accidentally passing plain values instead of DSH volatile refs')
    const t = setupPlugin(resolvedConfig, fakeServices('```json\n' + conclusion + '\n```'))
    const session = { id: 'session-profile-config', header: {}, deriveMessages: () => [{ role: 'user', content: 'hi' }] }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 40))
    let pendingAfterOne = []
    try { pendingAfterOne = await readdir(join(home, 'hermes-loop', 'pending')) } catch {}
    assert.equal(pendingAfterOne.length, 0, 'turnInterval=2 must not fire after one turn')

    t.fire(session, completedTurn)
    const stagedPending = await waitUntil(async () => {
      try { return (await readdir(join(home, 'hermes-loop', 'pending'))).length === 1 } catch { return false }
    })
    assert.ok(stagedPending, 'turnInterval=2 must fire on the second turn')
    const pending = await readdir(join(home, 'hermes-loop', 'pending'))
    const staged = JSON.parse(await readFile(join(home, 'hermes-loop', 'pending', pending[0]), 'utf8'))
    assert.equal(staged.mode, 'approval')
    let autoCreated = true
    try { await readFile(join(home, 'skills', 'profile-config-skill', 'SKILL.md'), 'utf8') } catch { autoCreated = false }
    assert.equal(autoCreated, false, 'mode=approval must stage rather than write')

    const armedReady = await waitUntil(async () => {
      try { return (await readFile(join(home, 'hermes-loop', 'activity.jsonl'), 'utf8')).includes('"event":"armed"') } catch { return false }
    })
    assert.ok(armedReady, 'armed event written')
    const activity = (await readFile(join(home, 'hermes-loop', 'activity.jsonl'), 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line))
    const armed = activity.find((event) => event.event === 'armed')
    assert.ok(armed, 'armed event exists')
    assert.equal(armed.config.mode, 'approval')
    assert.equal(armed.config.turnInterval, 2)
    assert.equal(armed.config.cooldownMinutes, 0)
    assert.ok(Object.values(armed.config).every((value) => value === null || typeof value !== 'object'), 'armed config has no placeholder objects')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('real host appends and replays review and notice messages', { skip: hostSessionModule ? false : 'set DSH_SESSION_MODULE to the built host session module' }, async () => {
  const hostModule = await import(pathToFileURL(hostSessionModule).href)
  const canCreateSession = typeof hostModule.Session?.create === 'function' && typeof hostModule.SessionId === 'function'
  const replaySession = (id, events) => canCreateSession
    ? hostModule.Session.create(hostModule.SessionId(id), events)
    : { snapshotEvents: () => events.map((event) => hostModule.snapshotSessionEvent(event)) }
  const messages = await captureReviewMessages()
  for (const message of messages) {
    const event = { type: 'user/message', seq: 0, time: 1, surfaceOp: 'append', data: message }
    const replay = replaySession('contract-replay', [event])
    assert.deepEqual(replay.snapshotEvents()[0].data, message)
  }
  const home = await mkdtemp(join(tmpdir(), 'hermes-host-notice-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    await mkdir(join(home, 'memory'), { recursive: true })
    await writeFile(join(home, 'memory', 'MEMORY.md'), '# MEMORY\n\n§ host memory contract\n')
    const memoryPlugin = setupPlugin({ turnInterval: 999 }, fakeServices('```json\n{"action":"nothing"}\n```'))
    const memorySession = { id: 'host-memory', header: {}, snapshotEvents: () => [] }
    const memoryClaim = claimUser('host-memory')
    const memoryDecision = await memoryPlugin.preStep(
      { agent: { session: memorySession }, messages: [memoryClaim], turn: 1, step: 1, signal: new AbortController().signal },
      () => ({ kind: 'enter', messages: [memoryClaim] }),
    )
    const memoryMessage = memoryDecision.messages.find((message) => message.source && message.source.kind === 'hermes-loop:memory')
    assert.ok(memoryMessage, 'host contract sees the memory pre-step message')
    assert.equal(memoryMessage.source.kind, MEMORY_MESSAGE_KIND)
    assert.equal(isValidV4SourceKind(memoryMessage.source.kind), true)
    assertV4ValidUserMessage(memoryMessage)
    const memoryReplay = replaySession('memory-replay', [{ type: 'user/message', seq: 0, time: 1, surfaceOp: 'append', data: memoryMessage }])
    assert.deepEqual(memoryReplay.snapshotEvents()[0].data, memoryMessage)

    const host = canCreateSession
      ? hostModule.Session.create(hostModule.SessionId('notice-host'), [])
      : (() => {
          const events = []
          return {
            append(type, data, options) {
              const event = hostModule.snapshotSessionEvent({ type, seq: events.length, time: 1, data, ...options })
              events.push(event)
              return event
            },
            snapshotEvents: () => events,
          }
        })()
    const conclusion = JSON.stringify({ action: 'create', skill: 'host-notice', description: 'd', body: 'b' })
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, fakeServices('```json\n' + conclusion + '\n```'))
    t.fire({ id: 'notice-source', header: {}, deriveMessages: () => [], append: (...args) => host.append(...args) }, completedTurn)
    await new Promise((r) => setTimeout(r, 100))
    const notice = host.snapshotEvents().find((event) => event.type === 'user/message')
    assert.ok(notice, t.warns.join('|'))
    assert.equal(notice.surfaceOp, 'append')
    assert.equal(notice.data.role, 'user')
    assert.ok(notice.data.id)
    assert.equal(notice.data.source.kind, 'plugin:hermes-loop')
    assert.equal(notice.data.source.plugin, 'hermes-loop')
    const replay = replaySession('notice-replay', host.snapshotEvents())
    assert.deepEqual(replay.snapshotEvents().find((event) => event.type === 'user/message').data, notice.data)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('loop end-to-end: threshold fires review, log-only mode logs the conclusion', async () => {
  const conclusion = JSON.stringify({ action: 'nothing', rationale: 'one-off task' })
  const services = fakeServices('```json\n' + conclusion + '\n```')
  const t = setupPlugin({ turnInterval: 2, cooldownMinutes: 0, mode: 'log-only' }, services)
  const session = { id: 'session-real', header: {}, deriveMessages: () => [{ role: 'user', content: 'hi' }] }
  t.fire(session, completedTurn)
  t.fire(session, completedTurn)
  await new Promise((r) => setTimeout(r, 80))
  // action=nothing 结算在 runner 内（无需进 writer），直接落日志
  assert.ok(t.infos.some((m) => m.includes('→ nothing') && m.includes('one-off task')), t.infos.join('|'))
})

test('loop end-to-end: auto mode lands the skill in $DSH_HOME/skills', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-home-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const conclusion = JSON.stringify({ action: 'create', skill: 'e2e-skill', description: 'from e2e test', body: 'e2e body' })
    const services = fakeServices('```json\n' + conclusion + '\n```')
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, services)
    const session = { id: 'session-e2e', header: { cwd: home }, deriveMessages: () => [{ role: 'user', content: 'do the thing' }] }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 80))
    const written = await readFile(join(home, 'skills', 'e2e-skill', 'SKILL.md'), 'utf8')
    assert.match(written, /e2e body/)
    assert.match(written, /description: "from e2e test"/)
    // review agent was created zero-tool, standard preset, subagent origin, dedicated namespace
    const createOpts = services.created.find((c) => c && c.sessionId)
    assert.match(createOpts.sessionId, /^hermes-loop-review-/)
    assert.equal(createOpts.meta.origin, 'subagent')
    assert.equal(createOpts.meta.agentPreset, 'standard')
    assert.match(createOpts.meta.cwd, /hermes-loop-home-/)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('exclusions and gating: self/subagent/aborted never count, cooldown gates', async () => {
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  let reviews = 0
  services.agents.create = async () => { reviews += 1; return { agent: fakeIdleAgent('{"action":"nothing"}'), dispose: async () => {} } }
  const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 60, mode: 'log-only' }, services)
  const session = { id: 'session-gate', header: {}, deriveMessages: () => [] }
  t.fire({ id: 'hermes-loop-review-x', header: {} }, completedTurn) // own namespace
  t.fire({ id: 'session-sub', header: { origin: 'subagent' } }, completedTurn) // subagent
  t.fire(session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } }) // aborted
  t.fire(session, { type: 'assistant/chunk' }) // unrelated event type
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(reviews, 0, 'no review for excluded sessions/events')
  t.fire(session, completedTurn) // 1st completed turn → fires (interval=1)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(reviews, 1)
  t.fire(session, completedTurn) // inside 60min cooldown → no second review
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(reviews, 1)
})

test('tool/call window also triggers; disabled plugin stays silent', async () => {
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  const t = setupPlugin({ turnInterval: 999, toolCallInterval: 3, cooldownMinutes: 0, mode: 'log-only' }, services)
  const session = { id: 'session-tools', header: {}, deriveMessages: () => [] }
  // tool 计数线与 Hermes 同构：计数随时累计，结算点仍在 turn 尾（不做 mid-turn 触发）
  t.fire(session, { type: 'tool/call' })
  t.fire(session, { type: 'tool/call' })
  t.fire(session, { type: 'tool/call' })
  await new Promise((r) => setTimeout(r, 40))
  assert.ok(t.infos.every((m) => !m.includes('→ nothing')), 'no mid-turn trigger')
  t.fire(session, completedTurn)
  await new Promise((r) => setTimeout(r, 80))
  assert.ok(t.infos.some((m) => m.includes('→ nothing')), 'tool window fired at turn end', t.infos.join('|'))

  const silent = setupPlugin({ enabled: false }, services)
  silent.fire(session, completedTurn)
  await new Promise((r) => setTimeout(r, 40))
  assert.ok(silent.infos.every((m) => !m.includes('log-only mode')))
})

test('unparseable conclusions are dropped with a warn, not written', async () => {
  const services = fakeServices('I think nothing is worth saving.')
  const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, services)
  const session = { id: 'session-junk', header: {}, deriveMessages: () => [] }
  t.fire(session, completedTurn)
  await new Promise((r) => setTimeout(r, 80))
  assert.ok(t.warns.some((m) => m.includes('unparseable')), t.warns.join('|'))
})

function fakeIdleAgent(text) {
  return {
    session: { seq: 0, events: [{ seq: 1, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } }] },
    followup() {}, whenIdle: async () => {}, cancel() {},
  }
}

// ── client API routes (fake webServer) ─────────────────────────────────

function fakeRes() {
  const res = { statusCode: null, headers: null, body: null }
  res.writeHead = (status, headers) => {
    res.statusCode = status
    res.headers = headers || {}
  }
  res.end = (b) => { res.body = b }
  return res
}

async function invokeRoute(t, req, peer) {
  assert.equal(t.routes.length, 1)
  const res = fakeRes()
  await t.routes[0].handler(req, res, peer)
  return res
}

function assertJsonRejection(res, status, errorPattern = /request rejected by hermes-loop trust fence/) {
  assert.equal(res.statusCode, status)
  assert.match(res.headers['content-type'], /^application\/json/)
  assert.ok(typeof res.body === 'string' && res.body.length > 0, 'rejection must not send an empty body')
  const body = JSON.parse(res.body)
  assert.match(body.error, errorPattern)
  return body
}

test('webServer route declares required auth and trusts the host-admitted peer without any admit re-check', async () => {
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  services.connection = {
    requestRejection: () => { throw new Error('legacy gate must not run for a host-admitted peer') },
    admit: () => { throw new Error('admit must not be re-run in the handler') },
  }
  const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, services)
  assert.equal(t.routes[0].auth, 'required', 'new hosts perform the full fence before the handler')
  const res = await invokeRoute(t, { method: 'GET', url: '/hermes-loop/api/status', headers: {} }, { id: 'host-peer' })
  assert.equal(res.statusCode, 200)
  const post = await invokeRoute(t, { method: 'POST', url: '/hermes-loop/api/not-a-route', headers: { origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080' } }, { id: 'host-peer' })
  assert.equal(post.statusCode, 404, 'a POST with Origin passes the host fence and reaches route dispatch')
})

test('new host fails closed with 403 JSON when the host fence did not pass a peer', async () => {
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  services.connection = { admit: () => { throw new Error('admit must not be re-run in the handler') } }
  const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, services)
  const res = await invokeRoute(t, { method: 'GET', url: '/hermes-loop/api/status', headers: {} })
  assertJsonRejection(res, 403, /^no admitted peer$/)
})

test('legacy requestRejection path still fences with JSON, undefined allows, throws fail closed', async () => {
  for (const status of [401, 403, 503]) {
    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    services.connection = { requestRejection: () => status }
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, services)
    const res = await invokeRoute(t, { method: 'GET', url: '/hermes-loop/api/status', headers: {} })
    assertJsonRejection(res, status)
  }
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  services.connection = { requestRejection: () => undefined }
  const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, services)
  const allowed = await invokeRoute(t, { method: 'GET', url: '/hermes-loop/api/status', headers: {} })
  assert.equal(allowed.statusCode, 200)
  const throwing = fakeServices('```json\n{"action":"nothing"}\n```')
  throwing.connection = { requestRejection: () => { throw new Error('legacy gate exploded') } }
  const throwingPlugin = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, throwing)
  assertJsonRejection(await invokeRoute(throwingPlugin, { method: 'GET', url: '/hermes-loop/api/status', headers: {} }), 403)
})

test('trust fence allows when the connection service is missing or exposes neither fence API', async () => {
  for (const connection of [undefined, null, {}, { requestRejection: 'not-a-function', admit: 42 }]) {
    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    services.connection = connection
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, services)
    const res = await invokeRoute(t, { method: 'GET', url: '/hermes-loop/api/status', headers: {} })
    assert.equal(res.statusCode, 200)
  }
})

test('GET /hermes-loop/api/status exposes settings, per-session counters and written skills', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-api-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, services)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(t.routes.length, 1)
    const route = t.routes[0]
    assert.equal(route.path, '/hermes-loop/api')
    const session = { id: 'session-api', header: {}, deriveMessages: () => [] }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 80))
    const res = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/status?sessionId=session-api' }, res)
    const body = JSON.parse(res.body)
    assert.equal(res.statusCode, 200)
    assert.equal(body.settings.mode, 'log-only')
    assert.equal(body.current.turns, 0) // 已被 review 消耗重置
    assert.ok(body.sessions['session-api'].lastReviewAt > 0)
    assert.ok(Array.isArray(body.activity) && body.activity.length > 0)
    assert.ok(Array.isArray(body.written))
    const notFound = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/nope' }, notFound)
    assert.equal(notFound.statusCode, 404)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('GET /status never blocks on a slow skills.snapshot (panel opens instantly)', async () => {
  // 回归：宿主的技能目录冷重扫要数秒（缓存失效后全量重读）。/status 若 await 它，
  // 打开面板 tab 就卡数秒。策略改为 stale-while-revalidate：请求路径只读插件内缓存，
  // 过期才后台单飞刷新（见 src/index.js refreshInvocable 注释）。
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-slow-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    let fulfilSnapshot
    services.skills = { snapshot: () => new Promise((r) => { fulfilSnapshot = r }) }
    const t = setupPlugin({}, services)
    await new Promise((r) => setTimeout(r, 30))
    const route = t.routes[0]
    // 种一条 usage 行，让 modelInvocable 列可观察
    const session = { id: 'session-slow', header: {}, deriveMessages: () => [] }
    t.fire(session, { type: 'tool/call', data: { name: 'skill', arguments: JSON.stringify({ name: 'slow-skill' }) } })

    // 首次请求：快照永不到达也不得阻塞（本机冷重扫实测 ~3.7s，这里用永不 settle 的 promise 顶格验证）
    const started = Date.now()
    const res = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/status?sessionId=session-slow' }, res)
    const elapsed = Date.now() - started
    assert.equal(res.statusCode, 200)
    assert.ok(elapsed < 500, `status must not await skills.snapshot (took ${elapsed}ms)`)
    const row = JSON.parse(res.body).usage.rows.find((r) => r.skill === 'slow-skill')
    assert.equal(row.modelInvocable, undefined, 'snapshot still pending → column stays undefined (UI shows —)')

    // 后台刷新落地 → 下一次请求不阻塞地拿到新值
    fulfilSnapshot({ skills: [{ name: 'slow-skill', invocation: { modelInvocable: false } }] })
    await new Promise((r) => setTimeout(r, 30))
    const res2 = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/status?sessionId=session-slow' }, res2)
    const row2 = JSON.parse(res2.body).usage.rows.find((r) => r.skill === 'slow-skill')
    assert.equal(row2.modelInvocable, false)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('GET /hermes-loop/api/skill serves SKILL.md content from snapshot dirs and the global fallback', async () => {
  // 面板「查看」按钮的数据源：① invocableCache 目录投影（含项目级技能）
  // ② 全局库直读。坏名字 400、两处都读不到 404。
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-skillview-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    // 全局库技能（writer/curator 的地盘）
    await mkdir(join(home, 'skills', 'panel-skill'), { recursive: true })
    await writeFile(
      join(home, 'skills', 'panel-skill', 'SKILL.md'),
      '---\nname: "panel-skill"\ndescription: "global library skill"\n---\n\n## Procedure\n\nglobal body\n')
    // 项目级技能：只存在于快照 resourceBase 指向的目录，不在全局库
    const projDir = await mkdtemp(join(tmpdir(), 'hermes-loop-proj-'))
    await mkdir(projDir, { recursive: true })
    await writeFile(join(projDir, 'SKILL.md'), '---\nname: "proj-skill"\ndescription: "project skill"\n---\n\n## Procedure\n\nproject body\n')

    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    services.skills = {
      snapshot: async () => ({
        skills: [
          { name: 'proj-skill', description: 'project skill', invocation: { modelInvocable: true }, resourceBase: { kind: 'directory', path: projDir } },
          { name: 'file-skill', resourceBase: { kind: 'file', path: '/x/file-skill.md' } },
        ],
        complete: true,
      }),
    }
    const t = setupPlugin({}, services)
    await new Promise((r) => setTimeout(r, 30))
    const route = t.routes[0]
    // 先打一次 /status 触发后台快照刷新，等它落地（single-flight，30ms 足够）
    await route.handler({ method: 'GET', url: '/hermes-loop/api/status?sessionId=' }, fakeRes())
    await new Promise((r) => setTimeout(r, 50))

    // ① 快照投影：项目级技能也能看
    const projRes = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/skill?name=proj-skill' }, projRes)
    assert.equal(projRes.statusCode, 200)
    const proj = JSON.parse(projRes.body)
    assert.equal(proj.name, 'proj-skill')
    assert.equal(proj.path, projDir)
    assert.equal(proj.description, 'project skill')
    assert.equal(proj.content, '## Procedure\n\nproject body\n', 'frontmatter must be stripped from the rendered body')

    // ② 全局库回退：不在快照里的技能直读全局库
    const globalRes = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/skill?name=panel-skill' }, globalRes)
    assert.equal(globalRes.statusCode, 200)
    const globalBody = JSON.parse(globalRes.body)
    assert.equal(globalBody.description, 'global library skill')
    assert.equal(globalBody.content, '## Procedure\n\nglobal body\n')

    // 单文件型 resourceBase 不投影，全局库也没有 → 404（错误进弹窗）
    const fileRes = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/skill?name=file-skill' }, fileRes)
    assert.equal(fileRes.statusCode, 404)

    // 缺失技能 404；坏名字（路径逃逸载体）400；缺名字 400
    const missing = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/skill?name=ghost-skill' }, missing)
    assert.equal(missing.statusCode, 404)
    const escape = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/skill?name=..%2Fescape' }, escape)
    assert.equal(escape.statusCode, 400)
    const noName = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/skill' }, noName)
    assert.equal(noName.statusCode, 400)
    await rm(projDir, { recursive: true, force: true })
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

// 0.1.7-style settings 服务桩：describe() 投影 volatile 值，update() 落到
// store（可注入故障），document-updated 事件手动触发。
function makeSettingsService({ failUpdate, initial } = {}) {
  const updates = []
  const listeners = []
  const store = { ...(initial || {}) }
  return {
    updates, listeners, store,
    describe: () => [{ ns: 'hermes-loop', value: { ...store }, user: { ...store } }],
    update: async (ns, patch) => {
      if (ns !== 'hermes-loop') throw new Error(`No configurable plugin entry "${ns}"`)
      if (failUpdate) throw new Error(failUpdate)
      updates.push({ ...patch })
      Object.assign(store, patch)
    },
    emitDocumentUpdated: (ns) => listeners.forEach((fn) => fn(ns)),
  }
}

test('POST /hermes-loop/api/settings persists the patch via ctx.settings.update (0.1.7)', async () => {
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  const settings = makeSettingsService()
  const t = setupPlugin({ turnInterval: 5 }, { ...services, settings })
  await new Promise((r) => setTimeout(r, 20))
  const route = t.routes[0]
  const res = fakeRes()
  await route.handler(reqBody({ patch: { mode: 'approval' } }), res)
  const body = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(settings.updates, [{ mode: 'approval' }])
  assert.equal(body.settings.mode, 'approval')
})

test('GET /status reflects live settings from the settings document (0.1.7 describe)', async () => {
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  const settings = makeSettingsService({ initial: { mode: 'log-only', cooldownMinutes: 7 } })
  const t = setupPlugin({}, { ...services, settings })
  await new Promise((r) => setTimeout(r, 20))
  const res = fakeRes()
  await t.routes[0].handler(makeGet('/hermes-loop/api/status'), res)
  const body = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(body.settings.mode, 'log-only', 'values from the settings document win over base config')
  assert.equal(body.settings.cooldownMinutes, 7)
})

test('live settings with undefined volatile keys do not clobber base defaults (issue #14)', async () => {
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  const settings = makeSettingsService({ initial: { mode: 'log-only', turnInterval: undefined, cooldownMinutes: undefined } })
  const t = setupPlugin({ turnInterval: 5, cooldownMinutes: 9, mode: 'auto' }, { ...services, settings })
  await new Promise((r) => setTimeout(r, 20))
  const res = fakeRes()
  await t.routes[0].handler(makeGet('/hermes-loop/api/status'), res)
  const body = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(body.settings.mode, 'log-only', 'defined keys from the settings document still win')
  assert.equal(body.settings.turnInterval, 5, 'undefined volatile keys must not override the base config')
  assert.equal(body.settings.cooldownMinutes, 9)
})

test('undefined volatile settings keep the auto-trigger alive instead of producing NaN gates (issue #14)', async () => {
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  const settings = makeSettingsService({ initial: { turnInterval: undefined, cooldownMinutes: undefined } })
  const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, { ...services, settings })
  const session = { id: 'session-undef', header: {}, deriveMessages: () => [] }
  t.fire(session, completedTurn)
  await new Promise((r) => setTimeout(r, 80))
  assert.ok(
    t.infos.some((m) => m.includes('→ nothing')),
    `review must still fire with undefined volatile settings: ${t.infos.join('|')}`,
  )
})

test('POST /settings survives a failing settings service via the in-memory fallback', async () => {
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  const settings = makeSettingsService({ failUpdate: 'No configurable plugin entry "hermes-loop"' })
  const t = setupPlugin({}, { ...services, settings })
  await new Promise((r) => setTimeout(r, 20))
  const res = fakeRes()
  await t.routes[0].handler(reqBody({ patch: { mode: 'approval', cooldownMinutes: 3 } }), res)
  const body = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(body.settings.mode, 'approval', 'the merge still applies for this run')
  assert.equal(body.settings.cooldownMinutes, 3)
  assert.equal(settings.updates.length, 0, 'the failed update must not be recorded')
  assert.ok(t.warns.some((w) => w.includes('仅本次运行生效')), 'the fallback is announced')
})

function makeGet(url) {
  const req = new (require('node:events').EventEmitter)()
  req.method = 'GET'
  req.url = url
  return req
}

function reqBody(obj) {
  const data = JSON.stringify(obj)
  const req = new (require('node:events').EventEmitter)()
  req.method = 'POST'
  req.url = '/hermes-loop/api/settings'
  process.nextTick(() => { req.emit('data', Buffer.from(data)); req.emit('end') })
  return req
}
reqBody.__doc = 'returns a live EventEmitter; route.handler must attach listeners synchronously'

// ── loop-aware section: registers only when hermes-prompt is absent ────

test('loop-aware section registers when hermesPrompt marker is absent', () => {
  const sections = []
  const ctx = {
    logger: { info() {}, warn() {} },
    on: () => () => {},
    effect: (fn) => fn(),
    get: () => undefined, // 无 hermes-prompt 标记
    systemPrompt: { section: (s) => { sections.push(s); return () => {} } },
    skills: { snapshot: async () => ({ skills: [] }) },
    settings: undefined,
  }
  plugin.apply(ctx, {})
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'hermes:loop-aware')
  assert.equal(sections[0].order, 51)
})

test('loop-aware section is skipped when hermesPrompt marker is present', () => {
  const sections = []
  const ctx = {
    logger: { info() {}, warn() {} },
    on: () => () => {},
    effect: (fn) => fn(),
    get: (name) => name === 'hermesPrompt' ? { version: '0.1.0' } : undefined,
    systemPrompt: { section: (s) => { sections.push(s); return () => {} } },
    skills: { snapshot: async () => ({ skills: [] }) },
    settings: undefined,
  }
  plugin.apply(ctx, {})
  assert.equal(sections.length, 0)
})

// ── source-session notice: appended as plugin notice on write ──────────

test('write outcomes echo a plugin-notice user/message into the source session', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-echo-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const notices = []
    const conclusion = JSON.stringify({ action: 'create', skill: 'echo-skill', description: 'd', body: 'b', rationale: '值得存' })
    const services = fakeServices('```json\n' + conclusion + '\n```')
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, services)
    const session = {
      id: 'session-echo',
      header: {},
      deriveMessages: () => [],
      append: (type, data, options) => { notices.push({ type, data, options }) },
    }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(notices.length, 1)
    assert.equal(notices[0].type, 'user/message')
    assert.equal(typeof notices[0].data.id, 'string')
    assert.ok(notices[0].data.id.length > 0)
    assert.equal(notices[0].data.role, 'user')
    assert.deepEqual(notices[0].options, { surfaceOp: 'append' })
    assert.equal(notices[0].data.source.kind, 'plugin:hermes-loop')
    assert.equal(notices[0].data.source.kind, NOTICE_SOURCE_KIND)
    assert.equal(isValidV4SourceKind(notices[0].data.source.kind), true)
    assert.equal(notices[0].data.source.plugin, 'hermes-loop')
    assert.equal(notices[0].data.source.form, 'notice')
    assert.match(notices[0].data.source.summary, /echo-skill/)
    assert.match(notices[0].data.source.summary, /值得存/)
    assertV4ValidUserMessage(notices[0].data)
    // append 抛错不影响写入流程
    const sessionBroken = {
      id: 'session-echo-broken',
      header: {},
      deriveMessages: () => [],
      append() { throw new Error('append not allowed here') },
    }
    t.fire(sessionBroken, completedTurn)
    await new Promise((r) => setTimeout(r, 100))
    const written = await readFile(join(home, 'skills', 'echo-skill', 'SKILL.md'), 'utf8')
    assert.match(written, /^---/)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('issue #17: all notifySourceSession paths emit v4-valid plugin:hermes-loop notices', async () => {
  async function captureNotices(config, conclusion, prepare) {
    const home = await mkdtemp(join(tmpdir(), 'hermes-loop-notice-paths-'))
    const oldHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      if (prepare !== undefined) await prepare(home)
      const notices = []
      const services = fakeServices('```json\n' + JSON.stringify(conclusion) + '\n```')
      const t = setupPlugin(config, services)
      const session = {
        id: 'session-notice-path',
        header: {},
        deriveMessages: () => [{ role: 'user', content: 'hi' }],
        append: (type, data) => notices.push({ type, data }),
      }
      t.fire(session, completedTurn)
      // Every path here must append exactly one notice. Wait for the append
      // instead of a fixed delay so slow CI disks cannot make this flaky.
      await waitUntil(() => notices.length > 0, 1500)
      return notices
    } finally {
      if (oldHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = oldHome
      for (let attempt = 0; ; attempt++) {
        try { await rm(home, { recursive: true, force: true }); break }
        catch (e) { if (e.code !== 'ENOTEMPTY' || attempt >= 4) throw e; await new Promise((r) => setTimeout(r, 25)) }
      }
    }
  }

  const assertNotice = (notices, label) => {
    assert.equal(notices.length, 1, `${label}: exactly one notice`)
    const notice = notices[0]
    assert.equal(notice.type, 'user/message')
    assert.equal(notice.data.role, 'user')
    assert.equal(notice.data.source.kind, 'plugin:hermes-loop')
    assert.equal(isValidV4SourceKind(notice.data.source.kind), true)
    assert.equal(notice.data.source.plugin, 'hermes-loop')
    assert.equal(notice.data.source.form, 'notice')
    assert.equal(typeof notice.data.source.summary, 'string')
    assert.ok(notice.data.source.summary.length > 0)
    assertV4ValidUserMessage(notice.data)
    return notice
  }

  // 1. approval 暂存
  const staged = await captureNotices(
    { turnInterval: 1, cooldownMinutes: 0, mode: 'approval' },
    { action: 'create', skill: 'approval-skill', description: 'd', body: 'b' })
  assert.match(assertNotice(staged, 'approval').data.source.summary, /已暂存待确认/)

  // 2. 技能新建
  const created = await captureNotices(
    { turnInterval: 1, cooldownMinutes: 0, mode: 'auto' },
    { action: 'create', skill: 'new-skill', description: 'd', body: 'b' })
  assert.match(assertNotice(created, 'create').data.source.summary, /已新建技能/)

  // 3. 技能修补
  const original = '---\nname: "patch-skill"\ndescription: "orig"\n---\n\nbody v1\n'
  const patched = await captureNotices(
    { turnInterval: 1, cooldownMinutes: 0, mode: 'auto' },
    { action: 'patch', skill: 'patch-skill', body: 'body v2', baseHash: sha256(original), baseDescription: 'orig' },
    async (home) => {
      await mkdir(join(home, 'skills', 'patch-skill'), { recursive: true })
      await writeFile(join(home, 'skills', 'patch-skill', 'SKILL.md'), original)
    })
  assert.match(assertNotice(patched, 'patch').data.source.summary, /已修补技能/)

  // 4. 守卫拒绝（create 撞已有技能 → create-conflict）
  const conflict = await captureNotices(
    { turnInterval: 1, cooldownMinutes: 0, mode: 'auto' },
    { action: 'create', skill: 'existing-skill', description: 'd', body: 'b' },
    async (home) => {
      await mkdir(join(home, 'skills', 'existing-skill'), { recursive: true })
      await writeFile(join(home, 'skills', 'existing-skill', 'SKILL.md'), original)
    })
  assert.match(assertNotice(conflict, 'guard-reject').data.source.summary, /被守卫拒绝/)

  // 5. 记忆写入
  const memory = await captureNotices(
    { turnInterval: 1, cooldownMinutes: 0, mode: 'auto' },
    { action: 'nothing', memory: { action: 'add', store: 'user', text: 'user prefers terse answers' } })
  assert.match(assertNotice(memory, 'memory').data.source.summary, /记忆/)
})

// ── manual review-now route ────────────────────────────────────────────

test('POST review-now starts a review for a live session, bypassing thresholds', async () => {
  const services = fakeServices('```json\n{"action":"nothing","rationale":"manual check"}\n```')
  const live = { id: 'session-manual', header: {}, deriveMessages: () => [] }
  const t = setupPlugin({ turnInterval: 999, cooldownMinutes: 999, mode: 'log-only' }, {
    ...services,
    sessions: { get: (sid) => sid === 'session-manual' ? live : undefined },
  })
  await new Promise((r) => setTimeout(r, 30))
  const route = t.routes[0]
  const post = (body) => new Promise((fulfil) => {
    const res = { statusCode: null, body: null, writeHead(s) { this.statusCode = s }, end(b) { this.body = b } }
    const req = new (require('node:events').EventEmitter)()
    req.method = 'POST'; req.url = '/hermes-loop/api/review-now'
    process.nextTick(() => { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end') })
    route.handler(req, res).then(() => fulfil({ status: res.statusCode, body: JSON.parse(res.body) }))
  })
  // 未知会话 → 404
  const missing = await post({ sessionId: 'session-ghost' })
  assert.equal(missing.status, 404)
  // 空 sessionId → 400
  const empty = await post({})
  assert.equal(empty.status, 400)
  // 正常触发：阈值远未达到也能立即复盘
  const ok = await post({ sessionId: 'session-manual' })
  assert.equal(ok.status, 202)
  assert.equal(ok.body.state, 'started')
  await new Promise((r) => setTimeout(r, 100))
  if (!t.infos.some((m) => m.includes('→ nothing'))) console.log('DEBUG infos:', t.infos, 'warns:', t.warns)
  assert.ok(t.infos.some((m) => m.includes('→ nothing')), 'manual review ran and concluded')
  // review 会话运行中重复点 → already-running（用阻塞 agent 模拟）
  let release
  const gate = new Promise((r) => { release = r })
  services.agents.create = async () => ({ agent: { ...fakeIdleAgent('{"action":"nothing"}'), whenIdle: () => gate }, dispose: async () => {} })
  const again = await post({ sessionId: 'session-manual' })
  assert.equal(again.body.state, 'started')
  await new Promise((r) => setTimeout(r, 30))
  const during = await post({ sessionId: 'session-manual' })
  assert.equal(during.body.state, 'already-running')
  release()
})

// ── skill usage statistics ─────────────────────────────────────────────

test('usage stats: skill tool/call counts, catalog exposure, persisted and exposed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-usage-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    const t = setupPlugin({ turnInterval: 999, mode: 'log-only' }, services)
    await new Promise((r) => setTimeout(r, 30))
    const route = t.routes[0]
    const session = { id: 'session-usage', header: {}, deriveMessages: () => [] }
    // 模型调用 skill 工具两次（mac-a）+ 一次（mac-b）
    t.fire(session, { type: 'tool/call', data: { name: 'skill', callId: 'c1', arguments: JSON.stringify({ name: 'mac-a' }) } })
    t.fire(session, { type: 'tool/call', data: { name: 'skill', callId: 'c2', arguments: JSON.stringify({ name: 'mac-a' }) } })
    t.fire(session, { type: 'tool/call', data: { name: 'skill', callId: 'c3', arguments: JSON.stringify({ name: 'mac-b' }) } })
    t.fire(session, { type: 'tool/call', data: { name: 'bash', callId: 'c4', arguments: '{}' } }) // 非 skill 工具不计数
    // 目录曝光（skill-catalog 注入）
    t.fire(session, { type: 'user/message', data: { content: [{ type: 'text', text: 'catalog' }], source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'mac-a' }, { name: 'ghost-skill' }] } } })
    // 防抖冲洗
    await new Promise((r) => setTimeout(r, 5600))
    const res = { statusCode: null, body: null, writeHead(s) { this.statusCode = s }, end(b) { this.body = b } }
    await route.handler({ method: 'GET', url: '/hermes-loop/api/status?sessionId=session-usage' }, res)
    const body = JSON.parse(res.body)
    if (body.usage.totalCalls !== 3) console.log('DEBUG usage:', JSON.stringify(body.usage), 'warns:', t.warns, 'routes:', t.routes.length)
    assert.equal(body.usage.totalCalls, 3)
    assert.equal(body.usage.rows.find((r) => r.skill === 'mac-a').count, 2)
    assert.ok(body.usage.rows.find((r) => r.skill === 'mac-a').lastUsedAt)
    assert.equal(body.usage.rows.find((r) => r.skill === 'ghost-skill').count, 0) // 只曝光未调用
    assert.equal(body.usage.neverCalled, 1)
    assert.equal(body.usage.catalogEntries, 2)
    // 持久化文件
    const saved = JSON.parse(await readFile(join(home, 'hermes-loop', 'usage.json'), 'utf8'))
    assert.equal(saved.usage['mac-a'].count, 2)
    assert.equal(saved.catalog['ghost-skill'].count, 1)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('usage stats survive a restart (loaded from usage.json)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-usage2-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    await mkdir(join(home, 'hermes-loop'), { recursive: true })
    await writeFile(join(home, 'hermes-loop', 'usage.json'), JSON.stringify({ savedAt: 'x', usage: { 'old-skill': { count: 7, lastUsedAt: '2026-08-01T00:00:00.000Z', lastSessionId: 's1' } }, catalog: {} }))
    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    const t = setupPlugin({ turnInterval: 999, mode: 'log-only' }, services)
    await new Promise((r) => setTimeout(r, 30))
    const res = { statusCode: null, body: null, writeHead(s) { this.statusCode = s }, end(b) { this.body = b } }
    await t.routes[0].handler({ method: 'GET', url: '/hermes-loop/api/status?sessionId=' }, res)
    const row = JSON.parse(res.body).usage.rows.find((r) => r.skill === 'old-skill')
    assert.equal(row.count, 7)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('mergeFrontmatter preserves governance keys (disable-model-invocation etc.) on patch', async () => {
  const dir = await tempGlobalDir()
  try {
    await mkdir(join(dir, 'governed'), { recursive: true })
    const original = '---\nname: "governed"\ndescription: "orig"\ndisable-model-invocation: true\nversion: "1.2"\n---\n\nbody v1\n'
    await writeFile(join(dir, 'governed', 'SKILL.md'), original)
    const ok = await applyConclusion(
      { action: 'patch', skill: 'governed', body: 'body v2', baseHash: sha256(original), baseDescription: 'orig' },
      { globalDir: dir })
    assert.equal(ok.result, 'patched')
    const after = await readFile(join(dir, 'governed', 'SKILL.md'), 'utf8')
    assert.match(after, /disable-model-invocation: true/)
    assert.match(after, /version: "1\.2"/)
    assert.match(after, /body v2/)
    assert.equal(descriptionOf(after), 'orig')
    // 纯函数：无 frontmatter 的内容回退为新建
    const fresh = mergeFrontmatter('plain body', 'x', 'd', 'nb')
    assert.match(fresh, /nb/)
    assert.match(fresh, /^---\nname: "x"/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

// ── Curator: setModelInvocation + curatorTransitions (pure) ─────────────

const { setModelInvocation, curatorTransitions } = plugin.__internals

test('setModelInvocation toggles disable-model-invocation, preserving other keys and body', () => {
  const base = '---\nname: "s"\ndescription: "d"\nversion: "1"\n---\n\nbody text\n'
  const off = setModelInvocation(base, false)
  assert.match(off, /disable-model-invocation: true/)
  assert.match(off, /version: "1"/)
  assert.match(off, /body text/)
  const on = setModelInvocation(off, true)
  assert.doesNotMatch(on, /disable-model-invocation/)
  assert.match(on, /version: "1"/)
  assert.match(on, /body text/)
  // 无 frontmatter：关=补一块，开=原样
  assert.match(setModelInvocation('no front', false), /^---\ndisable-model-invocation: true\n---\n\nno front/)
  assert.equal(setModelInvocation('no front', true), 'no front')
  // 幂等：重复关不叠加键
  const offTwice = setModelInvocation(off, false)
  assert.equal(offTwice.split('disable-model-invocation').length - 1, 1)
})

test('curatorTransitions: grace / stale / archive / revive / no-auto-unarchive / NaN safety', () => {
  const NOW = '2026-08-30T00:00:00.000Z'
  const days = (n) => new Date(Date.parse(NOW) - n * 86400000).toISOString()
  const opts = { now: NOW, staleDays: 30, archiveDays: 90 }
  const run = (records, usage = {}) => curatorTransitions(
    new Map(Object.entries(records)),
    new Map(Object.entries(usage)),
    opts)
  // 零调用且创建不足 30 天 → 宽限，不动
  assert.equal(run({ 'fresh': { createdAt: days(3), state: 'active' } }).length, 0)
  // 零调用但创建超过 90 天 → 直接归档（宽限只挡到 stale 线）
  assert.deepEqual(run({ 'old-virgin': { createdAt: days(100), state: 'active' } }),
    [{ skill: 'old-virgin', from: 'active', to: 'archived', reason: 'archive' }])
  // 40 天前用过 → stale（只标记）
  assert.deepEqual(run({ 'mid': { createdAt: days(100), state: 'active' } }, { mid: { count: 2, lastUsedAt: days(40) } }),
    [{ skill: 'mid', from: 'active', to: 'stale', reason: 'stale' }])
  // 已 stale 且仍 40 天 → 无重复转移
  assert.equal(run({ 'mid': { createdAt: days(100), state: 'stale' } }, { mid: { count: 2, lastUsedAt: days(40) } }).length, 0)
  // stale 期间又被用到 → 复活
  assert.deepEqual(run({ 'mid': { createdAt: days(100), state: 'stale' } }, { mid: { count: 3, lastUsedAt: days(1) } }),
    [{ skill: 'mid', from: 'stale', to: 'active', reason: 'revive' }])
  // active 且 100 天前用过 → 直接 archived
  assert.deepEqual(run({ 'dead': { createdAt: days(200), state: 'active' } }, { dead: { count: 5, lastUsedAt: days(100) } }),
    [{ skill: 'dead', from: 'active', to: 'archived', reason: 'archive' }])
  // archived 无自动出口——昨天被用过也不复活（恢复只能走 restore 路由）
  assert.equal(run({ 'dead': { createdAt: days(200), state: 'archived' } }, { dead: { count: 9, lastUsedAt: days(1) } }).length, 0)
  // lastRestoredAt 顶 anchor：恢复后不会再立刻归档
  assert.equal(run({ 'dead': { createdAt: days(200), state: 'active', lastRestoredAt: days(1) } }).length, 0)
  // 坏时间戳 fail-safe：不转移
  assert.equal(run({ 'broken': { createdAt: 'not-a-date', state: 'active' } }).length, 0)
})

// ── Curator routes e2e: run → archived + flag flipped; restore → flag removed ──

function postJson(url, obj) {
  const req = new (require('node:events').EventEmitter)()
  req.method = 'POST'
  req.url = url
  process.nextTick(() => { req.emit('data', Buffer.from(JSON.stringify(obj))); req.emit('end') })
  return req
}

test('curator: manual pass archives an aged managed skill (flag flip), restore reverses it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-curator-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const days = (n) => new Date(Date.now() - n * 86400000).toISOString()
    // 纳管技能落盘 + usage.json 种子（lastRunAt 置新，避免加载时的惰性 pass 抢先跑）
    await mkdir(join(home, 'skills', 'old-skill'), { recursive: true })
    await writeFile(join(home, 'skills', 'old-skill', 'SKILL.md'), '---\nname: "old-skill"\ndescription: "aged"\n---\n\naged body\n')
    await mkdir(join(home, 'skills', 'mid-skill'), { recursive: true })
    await writeFile(join(home, 'skills', 'mid-skill', 'SKILL.md'), '---\nname: "mid-skill"\ndescription: "stale-ish"\n---\n\nmid body\n')
    await mkdir(join(home, 'hermes-loop'), { recursive: true })
    await writeFile(join(home, 'hermes-loop', 'usage.json'), JSON.stringify({
      savedAt: days(0),
      usage: {
        'old-skill': { count: 3, lastUsedAt: days(100) },
        'mid-skill': { count: 2, lastUsedAt: days(40) },
      },
      catalog: {},
      curator: {
        lastRunAt: days(0), runCount: 1, lastSummary: 'seed',
        skills: {
          'old-skill': { createdAt: days(200), state: 'active' },
          'mid-skill': { createdAt: days(200), state: 'active' },
        },
      },
    }))
    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    const t = setupPlugin({}, services)
    await new Promise((r) => setTimeout(r, 50)) // usageLoaded
    const route = t.routes[0]

    // 巡检：old → archived（文件翻键），mid → stale（文件不动）
    const runRes = fakeRes()
    await route.handler(postJson('/hermes-loop/api/curator/run', {}), runRes)
    assert.equal(runRes.statusCode, 200)
    const report = JSON.parse(runRes.body).report
    assert.deepEqual(report.transitions.map((x) => [x.skill, x.to]).sort(),
      [['mid-skill', 'stale'], ['old-skill', 'archived']])
    assert.match(await readFile(join(home, 'skills', 'old-skill', 'SKILL.md'), 'utf8'), /disable-model-invocation: true/)
    assert.doesNotMatch(await readFile(join(home, 'skills', 'mid-skill', 'SKILL.md'), 'utf8'), /disable-model-invocation/)

    // status 快照透出状态与计数
    const statusRes = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/status?sessionId=' }, statusRes)
    const curator = JSON.parse(statusRes.body).curator
    assert.equal(curator.counts.archived, 1)
    assert.equal(curator.counts.stale, 1)
    assert.equal(curator.skills.find((r) => r.skill === 'old-skill').state, 'archived')

    // 恢复：移除治理键 + 状态回 active + lastRestoredAt 顶住再归档
    const restoreRes = fakeRes()
    await route.handler(postJson('/hermes-loop/api/curator/restore', { name: 'old-skill' }), restoreRes)
    assert.equal(restoreRes.statusCode, 200)
    assert.doesNotMatch(await readFile(join(home, 'skills', 'old-skill', 'SKILL.md'), 'utf8'), /disable-model-invocation/)
    const rerunRes = fakeRes()
    await route.handler(postJson('/hermes-loop/api/curator/run', {}), rerunRes)
    assert.equal(JSON.parse(rerunRes.body).report.transitions.length, 0, 'restored skill must not re-archive next pass')

    // 错误路径：非纳管 404，非归档 400，坏名字 400
    const unknown = fakeRes()
    await route.handler(postJson('/hermes-loop/api/curator/restore', { name: 'ghost' }), unknown)
    assert.equal(unknown.statusCode, 404)
    const notArchived = fakeRes()
    await route.handler(postJson('/hermes-loop/api/curator/restore', { name: 'old-skill' }), notArchived)
    assert.equal(notArchived.statusCode, 400)
    const badName = fakeRes()
    await route.handler(postJson('/hermes-loop/api/curator/restore', { name: 'Bad Name' }), badName)
    assert.equal(badName.statusCode, 400)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('curator: pre-existing plugin-created skills are backfilled from the audit ledger', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-backfill-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    // 存量：审计账本里有两条 created 记录；legacy-1 的文件还在，ghost-2 的文件被用户删了
    await mkdir(join(home, 'skills', 'legacy-1'), { recursive: true })
    await writeFile(join(home, 'skills', 'legacy-1', 'SKILL.md'), '---\nname: "legacy-1"\ndescription: "old"\n---\n\nbody\n')
    await mkdir(join(home, 'hermes-loop'), { recursive: true })
    await writeFile(join(home, 'hermes-loop', 'activity.jsonl'), [
      JSON.stringify({ at: '2026-08-28T15:00:00.000Z', event: 'write-outcome', skill: 'legacy-1', result: 'created', path: '/x' }),
      JSON.stringify({ at: '2026-08-28T16:00:00.000Z', event: 'write-outcome', skill: 'ghost-2', result: 'created', path: '/y' }),
      JSON.stringify({ at: '2026-08-29T00:00:00.000Z', event: 'write-outcome', skill: 'legacy-1', result: 'patched', path: '/x' }),
    ].join('\n') + '\n')
    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    const t = setupPlugin({}, services)
    await new Promise((r) => setTimeout(r, 80)) // usageLoaded + backfill
    const res = fakeRes()
    await t.routes[0].handler({ method: 'GET', url: '/hermes-loop/api/status?sessionId=' }, res)
    const skills = JSON.parse(res.body).curator.skills
    const legacy = skills.find((r) => r.skill === 'legacy-1')
    assert.ok(legacy, 'audit-ledger created skill must be backfilled into the managed set')
    assert.equal(legacy.createdAt, '2026-08-28T15:00:00.000Z')
    assert.equal(legacy.state, 'active')
    assert.ok(!skills.some((r) => r.skill === 'ghost-2'), 'deleted skill must not be managed (no ghosts)')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('curator: disabled setting skips the pass; created conclusions get registered as managed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-curator2-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    const t = setupPlugin({ curatorEnabled: false }, services)
    await new Promise((r) => setTimeout(r, 30))
    const route = t.routes[0]
    const runRes = fakeRes()
    await route.handler(postJson('/hermes-loop/api/curator/run', {}), runRes)
    assert.equal(JSON.parse(runRes.body).report.skipped, 'disabled')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }

  const home2 = await mkdtemp(join(tmpdir(), 'hermes-loop-curator3-'))
  process.env.DSH_HOME = home2
  try {
    const conclusion = JSON.stringify({ action: 'create', skill: 'curator-e2e', description: 'd', body: 'b' })
    const services = fakeServices('```json\n' + conclusion + '\n```')
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, services)
    const session = { id: 'session-cur', header: {}, deriveMessages: () => [] }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 120))
    const statusRes = fakeRes()
    await t.routes[0].handler({ method: 'GET', url: '/hermes-loop/api/status?sessionId=' }, statusRes)
    const row = JSON.parse(statusRes.body).curator.skills.find((r) => r.skill === 'curator-e2e')
    assert.ok(row, 'created skill must enter the managed set')
    assert.equal(row.state, 'active')
  } finally {
    process.env.DSH_HOME = oldHome
    await rm(home2, { recursive: true, force: true })
  }
})

// ── signal-accelerated triggering (v0.4) ─────────────────────────────────

function countingServices() {
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  const counter = { reviews: 0 }
  services.agents.create = async () => { counter.reviews += 1; return { agent: fakeIdleAgent('{"action":"nothing"}'), dispose: async () => {} } }
  return { services, counter }
}

test('signal: aborted turn accelerates the next completed turn below threshold', async () => {
  const { services, counter } = countingServices()
  const t = setupPlugin({ turnInterval: 999, toolCallInterval: 999, cooldownMinutes: 0, mode: 'log-only' }, services)
  const session = { id: 'session-sig-abort', header: {}, deriveMessages: () => [] }
  t.fire(session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(counter.reviews, 0, 'abort marks the window but never fires mid-turn')
  t.fire(session, completedTurn)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(counter.reviews, 1, 'accelerated window fires at the next completed turn despite thresholds')
  // 信号已被消费：再来一个 completed turn（仍低于阈值）不再触发
  t.fire(session, completedTurn)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(counter.reviews, 1, 'signal is consumed by the review it fired')
})

test('signal: tool failure burst accelerates at the configured minimum', async () => {
  const { services, counter } = countingServices()
  const t = setupPlugin({ turnInterval: 999, toolCallInterval: 999, cooldownMinutes: 0, mode: 'log-only', signalToolFailureMin: 3 }, services)
  const session = { id: 'session-sig-fail', header: {}, deriveMessages: () => [] }
  const okResult = { type: 'tool/result', data: { message: { isError: false, content: [] } } }
  const failResult = { type: 'tool/result', data: { message: { isError: true, content: [] } } }
  t.fire(session, failResult)
  t.fire(session, okResult) // 成功结果不计数
  t.fire(session, failResult)
  t.fire(session, completedTurn) // 只有 2 次失败，未到阈值 → 不触发
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(counter.reviews, 0, 'below the failure minimum: no acceleration')
  t.fire(session, failResult) // 第 3 次失败 → 窗口标记
  t.fire(session, completedTurn)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(counter.reviews, 1, 'third failure accelerates')
})

test('signal: correction words only count real user input, not plugin notices', async () => {
  const { services, counter } = countingServices()
  const t = setupPlugin({ turnInterval: 999, toolCallInterval: 999, cooldownMinutes: 0, mode: 'log-only' }, services)
  const session = { id: 'session-sig-word', header: {}, deriveMessages: () => [] }
  // 我们自己的回显（kind=plugin:hermes-loop）和目录注入（kind=skill-catalog）绝不算用户纠正
  t.fire(session, { type: 'user/message', data: { content: [{ type: 'text', text: '这个结果不对吧' }], source: { kind: 'plugin:hermes-loop', plugin: 'hermes-loop', form: 'notice' } } })
  t.fire(session, { type: 'user/message', data: { content: [{ type: 'text', text: '不对' }], source: { kind: 'skill-catalog', entries: [] } } })
  t.fire(session, completedTurn)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(counter.reviews, 0, 'plugin/catalog messages must not accelerate')
  t.fire(session, { type: 'user/message', data: { content: [{ type: 'text', text: '不对，重来' }], source: { kind: 'user' } } })
  t.fire(session, completedTurn)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(counter.reviews, 1, 'correction word in a real user message accelerates')
})

test('signal: master switch disables all acceleration; cooldown still gates signals', async () => {
  const { services, counter } = countingServices()
  const off = setupPlugin({ turnInterval: 999, cooldownMinutes: 0, mode: 'log-only', signalTriggerEnabled: false }, services)
  const session = { id: 'session-sig-off', header: {}, deriveMessages: () => [] }
  off.fire(session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  off.fire(session, { type: 'user/message', data: { content: [{ type: 'text', text: '不对' }], source: { kind: 'user' } } })
  off.fire(session, completedTurn)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(counter.reviews, 0, 'signalTriggerEnabled=false disables every signal kind')

  // 冷却仍生效：先正常触发一次复盘（turnInterval=1），随后信号命中，
  // 冷却期内的 completed turn 不能点火
  const gated = countingServices()
  const t2 = setupPlugin({ turnInterval: 1, cooldownMinutes: 60, mode: 'log-only' }, gated.services)
  const s2 = { id: 'session-sig-cool', header: {}, deriveMessages: () => [] }
  t2.fire(s2, completedTurn)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(gated.counter.reviews, 1)
  t2.fire(s2, { type: 'turn/end', data: { reason: { kind: 'aborted' } } }) // 信号命中
  t2.fire(s2, completedTurn) // 冷却中 → 不应触发
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(gated.counter.reviews, 1, 'cooldown gates signal-accelerated reviews too')
})

test('parseCorrectionWords splits comma/enumeration separators and lowercases', () => {
  const { parseCorrectionWords, matchCorrectionWord } = plugin.__internals
  assert.deepEqual(parseCorrectionWords('不对, Wrong， 重来；;Try Again\n别这样'), ['不对', 'wrong', '重来', 'try again', '别这样'])
  assert.equal(matchCorrectionWord('你这个结果 Wrong 吧', parseCorrectionWords('wrong')), 'wrong')
  assert.equal(matchCorrectionWord('完全正常', parseCorrectionWords('不对,错了')), undefined)
})

// ── 审查修复回归（2026-08-30 code review round）─────────────────────────

test('review fix: patch succeeds for skills with description longer than the catalog cap', async () => {
  // 回归 P1-1：baseDescription 曾用目录截断值做 CAS 基准，长描述技能永远 cas-conflict
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-longdesc-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const longDesc = 'd'.repeat(600) // 超过 catalogDescriptionMax 默认 500
    const skillDir = join(home, 'skills', 'long-desc-skill')
    await mkdir(skillDir, { recursive: true })
    const original = `---\nname: "long-desc-skill"\ndescription: "${longDesc}"\n---\n\noriginal body\n`
    await writeFile(join(skillDir, 'SKILL.md'), original)
    const conclusion = JSON.stringify({
      action: 'patch', skill: 'long-desc-skill', body: 'patched body',
      baseHash: sha256(original), baseDescription: longDesc,
    })
    const services = fakeServices('```json\n' + conclusion + '\n```')
    // snapshot 返回目录截断后的 description（复现真实环境），resourceBase 在全局库内
    services.skills = {
      snapshot: async () => ({ skills: [{ name: 'long-desc-skill', description: longDesc.slice(0, 500), resourceBase: { kind: 'directory', path: skillDir }, invocation: { modelInvocable: true } }], complete: true }),
    }
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, services)
    const session = { id: 'session-longdesc', header: {}, deriveMessages: () => [{ role: 'user', content: 'we used long-desc-skill today' }] }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 120))
    assert.match(await readFile(join(skillDir, 'SKILL.md'), 'utf8'), /patched body/, 'long-description skill must be patchable')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('review fix: project-level suspects are not injected (writer only knows the global library)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-proj-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    services.skills = {
      snapshot: async () => ({ skills: [{ name: 'proj-skill', description: 'project scoped', resourceBase: { kind: 'directory', path: join(home, 'project', '.dsh', 'skills', 'proj-skill') }, invocation: { modelInvocable: true } }], complete: true }),
    }
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, services)
    const session = { id: 'session-proj', header: {}, deriveMessages: () => [{ role: 'user', content: 'used proj-skill here' }] }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 80))
    const followup = services.created.find((c) => c && c.content)
    const prompt = followup.content[0].text
    assert.ok(!prompt.includes('### suspect:'), 'project-level skill must not be injected as a suspect (patch would be guaranteed patch-missing)')
    assert.ok(prompt.includes('proj-skill'), 'catalog listing still includes it')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('review fix: usage.json load merges with in-memory increments instead of clobbering', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-merge-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    await mkdir(join(home, 'hermes-loop'), { recursive: true })
    await writeFile(join(home, 'hermes-loop', 'usage.json'), JSON.stringify({
      savedAt: 'x',
      usage: { 'merge-skill': { count: 7, lastUsedAt: '2026-08-01T00:00:00.000Z' } },
      catalog: {},
    }))
    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    const t = setupPlugin({ turnInterval: 999, mode: 'log-only' }, services)
    const session = { id: 'session-merge', header: {}, deriveMessages: () => [] }
    // 加载 resolve 之前就可能到达的事件（竞态窗口）
    t.fire(session, { type: 'tool/call', data: { name: 'skill', arguments: JSON.stringify({ name: 'merge-skill' }) } })
    await new Promise((r) => setTimeout(r, 60))
    const res = fakeRes()
    await t.routes[0].handler({ method: 'GET', url: '/hermes-loop/api/status?sessionId=' }, res)
    assert.equal(JSON.parse(res.body).usage.rows.find((r) => r.skill === 'merge-skill').count, 8,
      'in-memory increment during the load window must survive the disk load')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('review fix: two same-tick thresholds never run concurrently (serial invariant)', async () => {
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  let inFlight = 0
  let maxInFlight = 0
  let gate
  const hold = new Promise((r) => { gate = r })
  let created = 0
  services.agents.create = async () => {
    created += 1
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    return {
      agent: {
        session: { seq: 0, events: [{ seq: 1, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '{"action":"nothing"}' }] } } }] },
        followup() {},
        whenIdle: () => (created === 1 ? hold : Promise.resolve()), // 第一个复盘吊住
        cancel() {},
      },
      dispose: async () => { inFlight -= 1 },
    }
  }
  const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, services)
  const s1 = { id: 'session-serial-1', header: {}, deriveMessages: () => [] }
  const s2 = { id: 'session-serial-2', header: {}, deriveMessages: () => [] }
  // 同一同步调用栈连发两个阈值命中——微任务间隙曾是串行不变量的破口
  t.fire(s1, completedTurn)
  t.fire(s2, completedTurn)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(created, 1, 'second review must queue, not start')
  assert.equal(maxInFlight, 1)
  gate() // 放行第一个 → drainNext 接力第二个
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(created, 2, 'queued review runs after the first finishes')
  assert.equal(maxInFlight, 1, 'never concurrent')
})

test('review fix: settings fallback path validates instead of raw Object.assign', async () => {
  const { sanitizeSettingsPatch } = plugin.__internals
  assert.deepEqual(sanitizeSettingsPatch({ mode: 'typo', turnInterval: 0, cooldownMinutes: -5 }), {})
  assert.deepEqual(sanitizeSettingsPatch({ mode: 'approval', turnInterval: 3 }), { mode: 'approval', turnInterval: 3 })
  // 路由级：无 settings scope 时非法 patch 不生效
  const services = fakeServices('```json\n{"action":"nothing"}\n```')
  const t = setupPlugin({}, services) // settings: undefined → 回退路径
  await new Promise((r) => setTimeout(r, 30))
  const res = fakeRes()
  await t.routes[0].handler(postJson('/hermes-loop/api/settings', { patch: { mode: 'typo', cooldownMinutes: -1 } }), res)
  const body = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(body.settings.mode, 'auto', 'invalid mode must not fall into the auto write branch silently')
  assert.equal(body.settings.cooldownMinutes, 30, 'out-of-range numbers rejected')
})

test('review fix: overlong description is truncated, not dropped (fail-closed stays for body)', () => {
  const c = parseConclusion(JSON.stringify({ action: 'create', skill: 'long-desc', description: 'x'.repeat(600), body: 'b' }))
  assert.ok(c, 'conclusion survives an overlong description')
  assert.equal(c.description.length, 500)
  assert.equal(parseConclusion(JSON.stringify({ action: 'create', skill: 'x', description: 'd', body: 'y'.repeat(129 * 1024) })), undefined, 'oversized body still fail-closed')
})

// ── Memory 通道（design §12，v0.5）──────────────────────────────────────

const {
  parseMemoryEntries, serializeMemoryEntries, planMemoryChange, scanMemoryEntry,
  applyMemoryConclusion, renderMemoryContext, memoryStoreFile,
} = plugin.__internals

test('memory store: parse/serialize round-trips § entries, ignores noise, flattens newlines', () => {
  const raw = '# MEMORY\n\n§ first entry\nsome handwritten note\n\n§ second entry\n'
  assert.deepEqual(parseMemoryEntries(raw), ['first entry', 'second entry'])
  assert.equal(serializeMemoryEntries('memory', ['a', 'b']), '# MEMORY\n\n§ a\n§ b\n')
  assert.equal(serializeMemoryEntries('user', []), '# USER\n\n')
  // 条目内换行折叠成空格：格式钉死一行一条
  assert.equal(parseMemoryEntries(serializeMemoryEntries('memory', ['x\ny']))[0], 'x y')
})

test('memory scan rejects invisible unicode, control chars and credential patterns', () => {
  assert.equal(scanMemoryEntry('normal entry about deploys'), null)
  assert.equal(scanMemoryEntry('has\u200Bzero-width'), 'invisible-unicode')
  assert.equal(scanMemoryEntry('bad\u0007bell'), 'control-char')
  assert.equal(scanMemoryEntry('the key is sk-abcdefghijklmnop123456 ok'), 'credential-pattern')
  assert.equal(scanMemoryEntry('password=hunter2'), 'credential-pattern')
})

test('issue #12: memory scan catches Chinese passphrases, JWTs and bearer tokens without false positives', () => {
  for (const text of [
    '密码是 abc12345',
    '口令 hunter2',
    '密码: hunter2',
    '密码：hunter2',
    '密钥是 hunter2',
    '秘钥=hunter2',
    '令牌：abcd1234',
    'bearer eyJhbGciOiJIUzI1NiJ9.abc.def',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl',
  ]) {
    assert.equal(scanMemoryEntry(text), 'credential-pattern', `must block: ${text}`)
  }
  for (const text of [
    'HA 端口:80',
    '服务跑在 19080 端口',
    '用户偏好中文交流',
    '密码策略需要足够长后再改',
    '口令验证流程已上线',
    'token 过期时间 30 分钟',
    '记住密码在凭据库里',
  ]) {
    assert.equal(scanMemoryEntry(text), null, `must pass: ${text}`)
  }
})

test('planMemoryChange: add appends; duplicate / scan / over-limit rejections (§12.4 ①②③)', () => {
  const base = ['existing entry']
  const ok = planMemoryChange(base, { action: 'add', text: 'fresh fact' }, { limit: 2200 })
  assert.equal(ok.ok, true)
  assert.equal(ok.result, 'added')
  assert.deepEqual(ok.entries, ['existing entry', 'fresh fact'])
  // ① 去重——规范化空白后相同即拒绝
  const dup = planMemoryChange(base, { action: 'add', text: 'existing   entry' }, { limit: 2200 })
  assert.equal(dup.ok, false)
  assert.equal(dup.reason, 'duplicate')
  // ② 扫描
  const scanned = planMemoryChange(base, { action: 'add', text: 'tok\u200Ben looks fine' }, { limit: 2200 })
  assert.equal(scanned.ok, false)
  assert.equal(scanned.reason, 'invisible-unicode')
  // ③ 限额：超限拒绝（不连坐 skill 由 dispatch 通道隔离保证）
  const over = planMemoryChange(base, { action: 'add', text: 'x'.repeat(50) }, { limit: 20 })
  assert.equal(over.ok, false)
  assert.equal(over.reason, 'over-limit')
})

test('planMemoryChange: replace/remove need oldText to hit exactly one entry (§12.4 ④)', () => {
  const base = ['alpha one', 'beta two']
  const rep = planMemoryChange(base, { action: 'replace', oldText: 'beta', text: 'beta three' }, { limit: 2200 })
  assert.equal(rep.ok, true)
  assert.equal(rep.result, 'replaced')
  assert.deepEqual(rep.entries, ['alpha one', 'beta three'])
  const amb = planMemoryChange(base, { action: 'remove', oldText: 'a' }, { limit: 2200 }) // 命中两条
  assert.equal(amb.ok, false)
  assert.equal(amb.reason, 'old-text-ambiguous')
  const miss = planMemoryChange(base, { action: 'remove', oldText: 'gamma' }, { limit: 2200 })
  assert.equal(miss.ok, false)
  assert.equal(miss.reason, 'old-text-missing')
  const rem = planMemoryChange(base, { action: 'remove', oldText: 'alpha one' }, { limit: 2200 })
  assert.equal(rem.ok, true)
  assert.deepEqual(rem.entries, ['beta two'])
})

test('parseConclusion: memory rides along; malformed memory drops without touching the skill conclusion', () => {
  const both = parseConclusion('{"action":"create","skill":"a-b","description":"d","body":"b","memory":{"action":"add","store":"memory","text":"fact","rationale":"r"}}')
  assert.equal(both.memory.action, 'add')
  assert.equal(both.memory.store, 'memory')
  // skill=nothing 但 memory 有效 → memory 保留（通道独立）
  const memOnly = parseConclusion('{"action":"nothing","memory":{"action":"add","store":"user","text":"likes terse answers"}}')
  assert.equal(memOnly.action, 'nothing')
  assert.equal(memOnly.memory.text, 'likes terse answers')
  // 畸形 memory（store 非法）只丢 memory
  const badStore = parseConclusion('{"action":"create","skill":"a-b","description":"d","body":"b","memory":{"action":"add","store":"galaxy","text":"x"}}')
  assert.equal(badStore.memory, undefined)
  // remove 缺 oldText → 丢 memory
  const noOld = parseConclusion('{"action":"nothing","memory":{"action":"remove","store":"memory"}}')
  assert.equal(noOld.memory, undefined)
  // 无 memory 字段 → undefined
  assert.equal(parseConclusion('{"action":"nothing"}').memory, undefined)
  // 超长 text 截断到 500（description 截断同款纪律）
  const long = parseConclusion('{"action":"nothing","memory":{"action":"add","store":"memory","text":"' + 'x'.repeat(600) + '"}}')
  assert.equal(long.memory.text.length, 500)
})

test('renderMemoryContext renders per-store usage; empty stores / all-disabled yield empty string', () => {
  const eff = { memoryEnabled: true, userProfileEnabled: true, memoryCharLimit: 2200, userCharLimit: 1375 }
  const readRaw = (store) => (store === 'memory' ? '# MEMORY\n\n§ fact one\n§ fact two\n' : '')
  const out = renderMemoryContext(eff, readRaw)
  assert.match(out, /长期记忆/)
  assert.match(out, /MEMORY（环境\/项目事实\/约定\/教训） — 16\/2200 字符 · 2 条/)
  assert.match(out, /§ fact one/)
  assert.doesNotMatch(out, /USER（用户画像/) // 空库整节不出现
  assert.equal(renderMemoryContext({ ...eff, memoryEnabled: false, userProfileEnabled: false }, readRaw), '')
  assert.equal(renderMemoryContext(eff, () => ''), '')
})

test('applyMemoryConclusion: add/dup/replace/remove land in dir; store-disabled short-circuits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-loop-mem-'))
  try {
    const limits = { memory: 2200, user: 1375 }
    const enabled = { memory: true, user: false }
    const add = await applyMemoryConclusion({ action: 'add', store: 'memory', text: 'publish needs otp' }, { dir, limits, enabled })
    assert.equal(add.result, 'added')
    assert.equal(add.entries, 1)
    assert.match(await readFile(join(dir, 'MEMORY.md'), 'utf8'), /^# MEMORY\n\n§ publish needs otp\n$/)
    const dup = await applyMemoryConclusion({ action: 'add', store: 'memory', text: 'publish needs otp' }, { dir, limits, enabled })
    assert.equal(dup.result, 'rejected')
    assert.equal(dup.reason, 'duplicate')
    const rep = await applyMemoryConclusion({ action: 'replace', store: 'memory', oldText: 'publish needs otp', text: 'publish must use otp' }, { dir, limits, enabled })
    assert.equal(rep.result, 'replaced')
    assert.match(await readFile(join(dir, 'MEMORY.md'), 'utf8'), /publish must use otp/)
    const dis = await applyMemoryConclusion({ action: 'add', store: 'user', text: 'x' }, { dir, limits, enabled })
    assert.equal(dis.result, 'store-disabled')
    const over = await applyMemoryConclusion({ action: 'add', store: 'memory', text: 'y'.repeat(3000) }, { dir, limits, enabled })
    assert.equal(over.result, 'rejected')
    assert.equal(over.reason, 'over-limit')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('issue #13: three changing runtime-context rounds carry memory once and never duplicate it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-memctx-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const marker = 'durable-memory-marker-13'
    await mkdir(join(home, 'memory'), { recursive: true })
    await writeFile(join(home, 'memory', 'MEMORY.md'), `# MEMORY\n\n§ ${marker} ${'x'.repeat(1200)} </system-reminder>\n`)

    const contexts = []
    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    services.systemPrompt = { section: () => {}, context: (c) => contexts.push(c) }
    const t = setupPlugin({ turnInterval: 999 }, services)
    assert.equal(contexts.length, 0, 'no systemPrompt.context registration remains')
    assert.ok((t.handlers.get('agent/pre-step') || []).length >= 1, 'memory pre-step listener registered')

    const events = []
    const session = { id: 'session-13', header: {}, snapshotEvents: () => events }
    const agent = { session }
    let memoryMessages = 0
    for (let round = 0; round < 3; round++) {
      const claimed = [claimUser(`round-${round}`)]
      const snapshot = {
        id: `runtime-${round}`,
        role: 'user',
        source: {
          kind: 'runtime-context',
          form: 'snapshot',
          sections: [{ name: 'timeline:maintenance', text: `timeline round ${round}` }],
        },
        content: [{ type: 'text', text: `<system-reminder>timeline round ${round}</system-reminder>` }],
      }
      const decision = await t.preStep(
        { agent, messages: claimed, turn: round + 1, step: 1, signal: new AbortController().signal },
        () => ({ kind: 'enter', messages: [...claimed, snapshot] }),
      )
      assert.equal(decision.kind, 'enter')
      const injected = decision.messages.filter((message) => message.source && message.source.kind === 'hermes-loop:memory')
      memoryMessages += injected.length
      if (round === 0) {
        assert.equal(injected.length, 1, 'first pre-step injects exactly one memory message')
        const message = injected[0]
        assert.equal(message.role, 'user')
        assert.equal(message.source.kind, MEMORY_MESSAGE_KIND)
        assert.equal(isValidV4SourceKind(message.source.kind), true)
        assertV4ValidUserMessage(message)
        assert.ok(typeof message.id === 'string' && message.id.length > 0)
        assert.ok(message.content[0].text.includes(marker))
        assert.ok(message.content[0].text.includes('<\\/system-reminder>'), 'closing reminder tag is escaped')
        assert.ok(!/<\/system-reminder\s*>/i.test(message.content[0].text), 'raw closing reminder tag cannot break out')
      } else {
        assert.equal(injected.length, 0, `round ${round} must not inject memory again`)
      }
      const runtimeMessage = decision.messages.find((message) => message.source && message.source.kind === 'runtime-context')
      assert.ok(runtimeMessage)
      assert.ok(!runtimeMessage.content[0].text.includes(marker), 'runtime-context snapshot never carries hermes memory')
      for (const message of decision.messages) {
        events.push({ type: 'user/message', data: message })
        t.fire(session, { type: 'user/message', data: message })
      }
    }
    assert.equal(memoryMessages, 1, 'three rounds produce one memory message total')
    const allText = events
      .filter((event) => event.type === 'user/message')
      .map((event) => event.data.content.map((block) => block.text || '').join(''))
      .join('\n')
    assert.equal(allText.match(new RegExp(marker, 'g')).length, 1, 'memory text appears once across the full session history')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('issue #13: legacy runtime-context sessions do not receive a duplicate memory message', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-legacy-mem-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    await mkdir(join(home, 'memory'), { recursive: true })
    await writeFile(join(home, 'memory', 'MEMORY.md'), '# MEMORY\n\n§ newer fact\n')
    const t = setupPlugin({ turnInterval: 999 }, fakeServices('```json\n{"action":"nothing"}\n```'))
    const legacy = {
      id: 'legacy-runtime',
      role: 'user',
      source: {
        kind: 'runtime-context',
        form: 'snapshot',
        sections: [{ name: 'hermes:memory', text: '# 长期记忆\n§ old fact' }],
      },
      content: [{ type: 'text', text: '# 长期记忆\n§ old fact' }],
    }
    const session = {
      id: 'legacy-session',
      header: {},
      snapshotEvents: () => [{ type: 'user/message', data: legacy }],
    }
    const injected = await preStepMemory(t, session, { session }, 'legacy-claim')
    assert.equal(injected.length, 0, 'legacy hermes:memory snapshot suppresses new injection')

    const resumed = {
      id: 'resumed-session',
      header: {},
      snapshotEvents: () => [{
        type: 'user/message',
        data: {
          id: 'existing-memory',
          role: 'user',
          source: { kind: 'hermes-loop:memory' },
          content: [{ type: 'text', text: '# MEMORY\n§ old fact' }],
        },
      }],
    }
    const resumedInjected = await preStepMemory(t, resumed, { session: resumed }, 'resume-claim')
    assert.equal(resumedInjected.length, 0, 'a resumed session with the injected memory message does not get another one')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('issue #13: memory pre-step injection is session-frozen and empty snapshots stay empty', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-memfreeze-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    await mkdir(join(home, 'memory'), { recursive: true })
    await writeFile(join(home, 'memory', 'MEMORY.md'), '# MEMORY\n\n§ durable fact\n')
    const t = setupPlugin({ turnInterval: 999 }, fakeServices('```json\n{"action":"nothing"}\n```'))

    const eventsA = []
    const sessionA = { id: 'session-A', header: {}, snapshotEvents: () => eventsA }
    const agentA = { session: sessionA }
    const first = await preStepMemory(t, sessionA, agentA, 'a-1')
    assert.equal(first.length, 1)
    assert.match(first[0].content[0].text, /§ durable fact/)
    for (const message of first) {
      eventsA.push({ type: 'user/message', data: message })
      t.fire(sessionA, { type: 'user/message', data: message })
    }

    await writeFile(join(home, 'memory', 'MEMORY.md'), '# MEMORY\n\n§ durable fact\n§ second fact\n')
    const second = await preStepMemory(t, sessionA, agentA, 'a-2')
    assert.equal(second.length, 0, 'frozen session ignores mid-session writes and never re-injects')

    const sessionB = { id: 'session-B', header: {}, snapshotEvents: () => [] }
    const nextSession = await preStepMemory(t, sessionB, { session: sessionB }, 'b-1')
    assert.equal(nextSession.length, 1)
    assert.match(nextSession[0].content[0].text, /§ second fact/)

    await rm(join(home, 'memory', 'MEMORY.md'))
    const sessionC = { id: 'session-C', header: {}, snapshotEvents: () => [] }
    const agentC = { session: sessionC }
    assert.equal((await preStepMemory(t, sessionC, agentC, 'c-1')).length, 0)
    await writeFile(join(home, 'memory', 'MEMORY.md'), '# MEMORY\n\n§ late fact\n')
    assert.equal((await preStepMemory(t, sessionC, agentC, 'c-2')).length, 0, 'empty snapshot stays frozen for the whole session')

    await rm(join(home, 'memory', 'MEMORY.md'))
    await mkdir(join(home, 'memory', 'MEMORY.md'))
    const sessionD = { id: 'session-D', header: {}, snapshotEvents: () => [] }
    assert.equal((await preStepMemory(t, sessionD, { session: sessionD }, 'd-1')).length, 0, 'read failure serves empty and never throws')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

async function runE2E(config, conclusionText, header = {}) {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-mem-e2e-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const notices = []
  const services = fakeServices('```json\n' + conclusionText + '\n```')
  const t = setupPlugin(config, services)
  const session = {
    id: 'session-mem-e2e',
    header,
    deriveMessages: () => [{ role: 'user', content: 'do the thing' }],
    append: (type, data) => notices.push(data),
  }
  t.fire(session, completedTurn)
  await new Promise((r) => setTimeout(r, 90))
  const followup = services.created.find((c) => c && c.content)
  return { home, oldHome, notices, t, followup }
}

test('e2e: an English preference puts English copy in the prompt the model receives', async () => {
  // The review prompt is assembled by the runner, so its language can only be
  // checked here rather than against the dictionaries. Asserting on a source-text
  // match for the runner's call is defeated by a comment holding the same string
  // and is blind to the resolved language, so this drives the real pipeline:
  // mount a locale-bearing settings service, force the transcript past its
  // truncation limit, and read the prompt that is actually sent.
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-i18n-e2e-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const services = fakeServices('```json\n{"action":"nothing","rationale":"nothing worth keeping"}\n```')
  services.settings = {
    describe: () => [
      { ns: 'hermes-loop', value: {} },
      { ns: 'locale', value: { preference: 'en' } },
    ],
    update: async () => {},
  }
  const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, services)
  // Enough messages to exceed DEFAULTS.maxTranscriptChars, so the truncation
  // marker is actually emitted rather than skipped.
  const many = Array.from({ length: 40 }, (_, i) => ({ role: 'user', content: `turn ${i} ` + 'm'.repeat(380) }))
  const session = {
    id: 'session-i18n-e2e',
    header: {},
    deriveMessages: () => many,
    append: () => {},
  }
  try {
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 90))
    const followup = services.created.find((c) => c && c.content)
    assert.ok(followup, 'the review agent must have been sent a prompt')
    const prompt = followup.content[0].text
    assert.match(prompt, /You are the background review agent/, 'the English review prompt was sent')
    assert.match(prompt, /## Session transcript \(tail-preserving truncation\)/, 'the English transcript heading was sent')
    assert.match(prompt, /…\(earlier messages dropped; tail kept\)/, 'the English truncation marker was sent')
    // The artifact language, not just the protocol's own copy: this is the line
    // whose absence let an `en` preference produce a fully Chinese skill.
    assert.ok(prompt.includes(plugin.__internals.REVIEW_LANGUAGE_DIRECTIVE.en),
      'the English prompt must pin the description/body language to English')
    assert.ok(!/[\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]/.test(prompt),
      'no CJK or full-width punctuation may reach an English prompt')
  } finally {
    for (const fn of t.cleanups) { try { fn() } catch {} }
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    // The activity journal is written fire-and-forget (mkdir → appendFile, not
    // awaited at the call site). A write armed during the review can land while
    // rm() is tearing the temp home down, recreating `<home>/hermes-loop/` and
    // surfacing ENOTEMPTY. Retry a few times on that race; anything else rethrows.
    for (let attempt = 0; ; attempt++) {
      try { await rm(home, { recursive: true, force: true }); break }
      catch (e) { if (e.code !== 'ENOTEMPTY' || attempt >= 4) throw e; await new Promise((r) => setTimeout(r, 25)) }
    }
  }
})

test('memory e2e: skill=nothing with memory add writes USER.md, echoes a notice, injects entries into the review prompt', async () => {
  const conclusion = JSON.stringify({ action: 'nothing', rationale: 'no skill this time', memory: { action: 'add', store: 'user', text: 'user prefers terse answers', rationale: 'said 直接给答案' } })
  const { home, oldHome, notices, followup } = await runE2E({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, conclusion)
  try {
    assert.match(await readFile(join(home, 'memory', 'USER.md'), 'utf8'), /§ user prefers terse answers/)
    assert.ok(notices.some((n) => n.source && n.source.form === 'notice' && n.source.summary.includes('记忆')), notices.map((n) => n.source && n.source.summary).join('|'))
    assert.ok(notices.some((n) => n.source.summary.includes('下个会话生效')), 'echo must state next-session semantics')
    // 当前记忆条目注入 review prompt（oldText 定位与去重的基准）+ 记忆规则段（按需产出）
    assert.ok(JSON.stringify(followup).includes('当前记忆条目'))
    assert.ok(JSON.stringify(followup).includes('多数复盘应该没有记忆'))
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('memory e2e: combined conclusion writes skill AND memory; guards only reject their own channel', async () => {
  const conclusion = JSON.stringify({
    action: 'create', skill: 'mem-e2e-skill', description: 'has both channels', body: 'body here',
    memory: { action: 'add', store: 'memory', text: 'deploy needs otp' },
  })
  const { home, oldHome } = await runE2E({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, conclusion)
  try {
    assert.match(await readFile(join(home, 'skills', 'mem-e2e-skill', 'SKILL.md'), 'utf8'), /body here/)
    assert.match(await readFile(join(home, 'memory', 'MEMORY.md'), 'utf8'), /§ deploy needs otp/)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('memory e2e: log-only logs the memory conclusion without touching disk; approval stages a pending JSON', async () => {
  const mkConclusion = () => JSON.stringify({ action: 'nothing', memory: { action: 'add', store: 'memory', text: 'web runs on 19080' } })
  // log-only
  {
    const { home, oldHome, t } = await runE2E({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, mkConclusion())
    try {
      assert.ok(t.infos.some((m) => m.includes('log-only') && m.includes('memory')), t.infos.join('|'))
      let absent = false
      try { await readFile(join(home, 'memory', 'MEMORY.md'), 'utf8') } catch { absent = true }
      assert.ok(absent, 'log-only must not write memory files')
    } finally {
      if (oldHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = oldHome
      await rm(home, { recursive: true, force: true })
    }
  }
  // approval：纯记忆结论也有稳定 pending 标识与 memoryDir 提示
  {
    const { home, oldHome } = await runE2E({ turnInterval: 1, cooldownMinutes: 0, mode: 'approval' }, mkConclusion())
    try {
      const { readdir } = await import('node:fs/promises')
      const staged = await readdir(join(home, 'hermes-loop', 'pending'))
      assert.equal(staged.length, 1)
      assert.match(staged[0], /-memory-memory\.json$/)  // `${ts36}-memory-${store}` 后缀
      const payload = JSON.parse(await readFile(join(home, 'hermes-loop', 'pending', staged[0]), 'utf8'))
      assert.equal(payload.memoryDir, join(home, 'memory'))
      assert.equal(payload.conclusion.memory.text, 'web runs on 19080')
    } finally {
      if (oldHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = oldHome
      await rm(home, { recursive: true, force: true })
    }
  }
})

test('GET status exposes memory stores (enabled/chars/limit/entries) and the last memory outcome', async () => {
  const conclusion = JSON.stringify({ action: 'nothing', memory: { action: 'add', store: 'memory', text: 'fact for status' } })
  const { home, oldHome, t } = await runE2E({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, conclusion)
  try {
    const route = t.routes[0]
    const res = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/status' }, res)
    const body = JSON.parse(res.body)
    assert.equal(res.statusCode, 200)
    assert.ok(body.memory && body.memory.stores)
    const mem = body.memory.stores.memory
    assert.equal(mem.enabled, true)
    assert.equal(mem.chars, 'fact for status'.length)
    assert.equal(mem.limit, 2200)
    assert.equal(mem.entries, 1)
    assert.ok(mem.lastWriteAt, 'lastWriteAt fed from the memory-outcome audit record')
    assert.equal(body.memory.stores.user.entries, 0)
    assert.equal(body.memory.lastOutcome.result, 'added')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('v0.5 追加：默认纠正词表含「记住,记忆」持久化意图词，不含「总结」', () => {
  const words = plugin.__internals.parseCorrectionWords(DEFAULTS.signalCorrectionWords)
  assert.ok(words.includes('记住') && words.includes('记忆'))
  assert.ok(!words.includes('总结'), '总结 too common — deliberately excluded')
  assert.ok(!words.includes('wrong ') && words.includes('wrong'))
})

test('v0.5 追加：默认词表下「记住：X」命中信号提前复盘，「总结一下」不触发', async () => {
  const fire1 = countingServices()
  const t1 = setupPlugin({ turnInterval: 999, toolCallInterval: 999, cooldownMinutes: 0, mode: 'log-only' }, fire1.services)
  const s = { id: 'session-remember', header: {}, deriveMessages: () => [] }
  // 不传 signalCorrectionWords → 用 DEFAULTS（含记住/记忆）
  t1.fire(s, { type: 'user/message', data: { content: [{ type: 'text', text: '帮我记住：web 跑在 19080' }], source: { kind: 'user' } } })
  t1.fire(s, completedTurn)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(fire1.counter.reviews, 1, '记住 in default word list accelerates the review')
  t1.fire(s, { type: 'user/message', data: { content: [{ type: 'text', text: '总结一下这段代码' }], source: { kind: 'user' } } })
  t1.fire(s, completedTurn)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(fire1.counter.reviews, 1, '总结 stays out of the default list; cooldown would gate anyway')

  const fire2 = countingServices()
  const t2 = setupPlugin({ turnInterval: 999, toolCallInterval: 999, cooldownMinutes: 0, mode: 'log-only', signalCorrectionWords: '不对,错了' }, fire2.services)
  t2.fire(s, { type: 'user/message', data: { content: [{ type: 'text', text: '记住这个' }], source: { kind: 'user' } } })
  t2.fire(s, completedTurn)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(fire2.counter.reviews, 0, 'user-overridden word list replaces the defaults entirely')
})

test('v0.5 追加：status 的 memory.items 带只读条目原文', async () => {
  const conclusion = JSON.stringify({ action: 'nothing', memory: { action: 'add', store: 'memory', text: 'fact for items' } })
  const { home, oldHome, t } = await runE2E({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, conclusion)
  try {
    const route = t.routes[0]
    const res = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/status' }, res)
    const body = JSON.parse(res.body)
    assert.deepEqual(body.memory.stores.memory.items, ['fact for items'])
    assert.deepEqual(body.memory.stores.user.items, [])
    assert.equal(body.memory.stores.memory.entries, 1) // entries 仍是计数
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

// ── 工作区记忆（design §13，v0.6）──────────────────────────────────────────

const {
  workspaceSlug, workspaceMemoryDir, workspaceCwdHeader, workspaceCwdOf, scopeCwd,
  renderReviewMemoryBlock,
} = plugin.__internals

test('workspaceSlug: cwd 折成 Claude 风格 slug；空/非法输入返回 undefined；超长截断带哈希', () => {
  assert.equal(workspaceSlug('/Users/mac/projects/ts/dsh-plugins'), '-Users-mac-projects-ts-dsh-plugins')
  assert.equal(workspaceSlug('C:\\code\\proj'), 'C--code-proj')
  assert.equal(workspaceSlug('/x'), '-x')
  assert.equal(workspaceSlug(undefined), undefined)
  assert.equal(workspaceSlug(''), undefined)
  assert.equal(workspaceSlug('   '), undefined)
  assert.equal(workspaceSlug(42), undefined)
  // 超长路径：≤128 字符、带 8 位哈希后缀、同输入确定性
  const longCwd = '/very/' + 'deep/'.repeat(40) + 'leaf'
  const slug = workspaceSlug(longCwd)
  assert.ok(slug.length <= 128, `slug length ${slug.length} must be ≤128`)
  assert.equal(slug, workspaceSlug(longCwd), 'deterministic')
  assert.notEqual(slug, workspaceSlug(longCwd + '2'), 'different paths must not collide on the prefix')
  assert.match(slug, /-[0-9a-f]{8}$/, 'truncated slug carries an 8-char hash suffix')
})

test('workspaceMemoryDir 与 cwd 头注释：目录解析、slug 不可逆时的自描述回读', () => {
  const dir = workspaceMemoryDir('/Users/mac/proj')
  assert.equal(dir, join(process.env.DSH_HOME, 'memory', 'workspaces', '-Users-mac-proj'))
  assert.equal(workspaceMemoryDir(undefined), undefined)
  assert.equal(workspaceCwdOf(`# MEMORY\n${workspaceCwdHeader('/Users/mac/proj')}\n\n§ a\n`), '/Users/mac/proj')
  assert.equal(workspaceCwdOf('# MEMORY\n\n§ a\n'), undefined)
})

test('scopeCwd: 从 agent scope 的 session.header.cwd 提取；任何一环缺席都按无 cwd 处理', () => {
  assert.equal(scopeCwd({ session: { header: { cwd: '/a/b' } } }), '/a/b')
  assert.equal(scopeCwd({ session: { header: {} } }), undefined)
  assert.equal(scopeCwd({ session: {} }), undefined)
  assert.equal(scopeCwd({}), undefined)
  assert.equal(scopeCwd(undefined), undefined)
  assert.equal(scopeCwd({ session: { header: { cwd: '' } } }), undefined)
  const evil = {}
  Object.defineProperty(evil, 'session', { get() { throw new Error('boom') } })
  assert.equal(scopeCwd(evil), undefined, 'getter 抛错绝不扩散到 assemble 关键路径')
})

test('parseMemoryConclusion scope（§13）：project/global 保留，畸形抹字段，user 恒全局', () => {
  const proj = parseConclusion('{"action":"nothing","memory":{"action":"add","store":"memory","scope":"project","text":"port is 19080"}}')
  assert.equal(proj.memory.scope, 'project')
  const glob = parseConclusion('{"action":"nothing","memory":{"action":"add","store":"memory","scope":"global","text":"x"}}')
  assert.equal(glob.memory.scope, 'global')
  // 缺席 → 无 scope 键（缺省全局，v0.5 行为不变）
  const absent = parseConclusion('{"action":"nothing","memory":{"action":"add","store":"memory","text":"x"}}')
  assert.ok(!('scope' in absent.memory))
  // 畸形 scope 只抹字段不丢结论
  const bad = parseConclusion('{"action":"nothing","memory":{"action":"add","store":"memory","scope":"galaxy","text":"x"}}')
  assert.ok(bad.memory && !('scope' in bad.memory), 'invalid scope is dropped, the conclusion survives')
  // store=user 恒全局：scope 抹除
  const user = parseConclusion('{"action":"nothing","memory":{"action":"add","store":"user","scope":"project","text":"x"}}')
  assert.ok(!('scope' in user.memory))
})

test('serializeMemoryEntries 带 header：cwd 注释插在标题与条目之间；两参输出不变', () => {
  assert.equal(serializeMemoryEntries('memory', ['a'], '<!-- cwd: /x -->'), '# MEMORY\n<!-- cwd: /x -->\n\n§ a\n')
  assert.equal(serializeMemoryEntries('memory', [], '<!-- cwd: /x -->'), '# MEMORY\n<!-- cwd: /x -->\n\n')
  assert.equal(serializeMemoryEntries('memory', ['a']), '# MEMORY\n\n§ a\n')
  assert.equal(serializeMemoryEntries('memory', ['a'], ''), '# MEMORY\n\n§ a\n', 'empty header is no header')
  // header 行被 § 解析忽略——round-trip 不丢条目
  assert.deepEqual(parseMemoryEntries(serializeMemoryEntries('memory', ['a'], '<!-- cwd: /x -->')), ['a'])
})

test('renderMemoryContext 工作区层（§13）：第四参驱动；全局空而工作区有条目也渲染', () => {
  const eff = { memoryEnabled: true, userProfileEnabled: true, memoryCharLimit: 2200, userCharLimit: 1375 }
  const readRaw = (store) => (store === 'memory' ? '§ global fact' : '')
  const ws = { label: '/Users/mac/proj', raw: '§ workspace fact\n§ another ws fact' }
  const out = renderMemoryContext(eff, readRaw, 'zh', ws)
  assert.match(out, /## MEMORY（环境\/项目事实\/约定\/教训） — 11\/2200 字符 · 1 条\n§ global fact/)
  // 字符数 = 条目正文合计（'workspace fact' 14 + 'another ws fact' 15）
  assert.match(out, /## MEMORY · 工作区（\/Users\/mac\/proj） — 29\/2200 字符 · 2 条\n§ workspace fact\n§ another ws fact/)
  // 顺序：全局 memory → 工作区 memory → user
  assert.ok(out.indexOf('§ global fact') < out.indexOf('§ workspace fact'))
  // en 分支
  const en = renderMemoryContext(eff, readRaw, 'en', ws)
  assert.match(en, /## MEMORY · workspace \(\/Users\/mac\/proj\) — 29\/2200 chars · 2 entries/)
  // 全局空 + 工作区有条目 → 工作区小节照常出现
  const onlyWs = renderMemoryContext(eff, () => '', 'zh', ws)
  assert.match(onlyWs, /MEMORY · 工作区/)
  // 工作区空 → 整节不出现（与空库不出现同款纪律）
  const emptyWs = renderMemoryContext(eff, readRaw, 'zh', { label: '/x', raw: '' })
  assert.doesNotMatch(emptyWs, /工作区/)
  // 第四参缺席 → 与 v0.5 逐字一致（parity 断言在 i18n.test.mjs 钉住，这里自查一遍）
  assert.equal(renderMemoryContext(eff, readRaw, 'zh'), renderMemoryContext(eff, readRaw, 'zh', undefined))
})

test('renderReviewMemoryBlock 工作区变体：标题换 MEMORY（工作区），默认形态逐字不变', () => {
  const block = renderReviewMemoryBlock([
    { store: 'memory', entries: ['global fact'] },
    { store: 'memory', entries: ['ws fact'], variant: 'workspace' },
    { store: 'user', entries: [] },
  ], 'zh')
  assert.match(block, /### MEMORY（1 条）\n§ global fact/)
  assert.match(block, /### MEMORY（工作区）（1 条）\n§ ws fact/)
  const en = renderReviewMemoryBlock([{ store: 'memory', entries: ['a'], variant: 'workspace' }], 'en')
  assert.match(en, /### MEMORY \(workspace\) \(1 entry\)/)
  // variant 只对 memory 库有意义：user 库带 variant 不换标题
  const userVariant = renderReviewMemoryBlock([{ store: 'user', entries: ['a'], variant: 'workspace' }], 'zh')
  assert.match(userVariant, /### USER（1 条）/)
})

test('reviewPrompt scope 行（§13）：记忆通道开即常出现（无独立开关）；两库全关才消失', () => {
  const on = plugin.__internals.reviewPrompt({ memoryEnabled: true })
  assert.ok(on.includes('"scope": "project" | "global"'), 'zh prompt carries the scope protocol line')
  assert.ok(on.includes('MEMORY（工作区）'), 'zh prompt explains the workspace layer')
  // 只开 user 库也算记忆通道开——scope 行只对 store="memory" 有意义，但协议示例
  // 与分层指引是 memory 段的一部分，随段出现（store="memory" 的结论此时会被
  // store-disabled 守卫拒掉，行为一致）
  const userOnly = plugin.__internals.reviewPrompt({ memoryEnabled: false, userProfileEnabled: true })
  assert.ok(userOnly.includes('"scope": "project" | "global"'))
  const memoryOff = plugin.__internals.reviewPrompt({ memoryEnabled: false, userProfileEnabled: false })
  assert.ok(!memoryOff.includes('"scope"'), 'memory channel fully off → no scope lines')
  const en = plugin.__internals.reviewPrompt({ memoryEnabled: true }, 'en')
  assert.ok(en.includes('"scope": "project" | "global"'))
  assert.ok(en.includes('MEMORY (workspace)'))
  assert.ok(!/[\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]/.test(en), 'en prompt with scope lines stays CJK-free')
})

test('memory e2e: scope:project 写入工作区库（带 cwd 头注释），全局库不动，复盘 prompt 带工作区块', async () => {
  const cwd = '/tmp/fake-workspace-proj'
  const conclusion = JSON.stringify({
    action: 'nothing',
    memory: { action: 'add', store: 'memory', scope: 'project', text: 'web runs on 19080', rationale: '项目端口' },
  })
  const { home, oldHome, notices, followup } = await runE2E({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, conclusion, { cwd })
  try {
    const wsFile = join(home, 'memory', 'workspaces', workspaceSlug(cwd), 'MEMORY.md')
    const raw = await readFile(wsFile, 'utf8')
    assert.match(raw, /§ web runs on 19080/)
    assert.match(raw, /<!-- cwd: \/tmp\/fake-workspace-proj -->/, 'workspace file carries the cwd header')
    // 全局库不受影响
    let globalAbsent = false
    try { await readFile(join(home, 'memory', 'MEMORY.md'), 'utf8') } catch { globalAbsent = true }
    assert.ok(globalAbsent, 'project-scoped conclusion must not touch the global store')
    // 回显标明工作区层
    assert.ok(notices.some((n) => n.source && n.source.summary && n.source.summary.includes('MEMORY·工作区')),
      notices.map((n) => n.source && n.source.summary).join('|'))
    // 复盘 prompt：工作区块（空库也注入）+ scope 协议行（直接读消息正文，
    // 不走 JSON.stringify——转义会改写引号）
    const promptText = followup.content[0].text
    assert.ok(promptText.includes('MEMORY（工作区）'), 'review prompt carries the workspace block label')
    assert.ok(promptText.includes('"scope": "project" | "global"'), 'review prompt carries the scope protocol line')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('memory e2e: scope:project 在 cwd 缺席时回退全局库（fail-open 保数据）', async () => {
  const conclusion = JSON.stringify({
    action: 'nothing',
    memory: { action: 'add', store: 'memory', scope: 'project', text: 'fallback fact' },
  })
  // cwd 缺席（header {}）→ 全局库
  const { home, oldHome } = await runE2E({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, conclusion)
  try {
    assert.match(await readFile(join(home, 'memory', 'MEMORY.md'), 'utf8'), /§ fallback fact/)
    let wsAbsent = false
    try { await readdir(join(home, 'memory', 'workspaces')) } catch { wsAbsent = true }
    assert.ok(wsAbsent, 'no workspace dir may be created without cwd')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('memory e2e: approval 模式暂存 scope:project 结论时 memoryDir 记工作区目录并带 cwd', async () => {
  const cwd = '/tmp/fake-approval-ws'
  const conclusion = JSON.stringify({
    action: 'nothing',
    memory: { action: 'add', store: 'memory', scope: 'project', text: 'pending ws fact' },
  })
  const { home, oldHome } = await runE2E({ turnInterval: 1, cooldownMinutes: 0, mode: 'approval' }, conclusion, { cwd })
  try {
    const staged = await readdir(join(home, 'hermes-loop', 'pending'))
    assert.equal(staged.length, 1)
    const payload = JSON.parse(await readFile(join(home, 'hermes-loop', 'pending', staged[0]), 'utf8'))
    assert.equal(payload.memoryDir, join(home, 'memory', 'workspaces', workspaceSlug(cwd)))
    assert.equal(payload.cwd, cwd)
    assert.equal(payload.conclusion.memory.scope, 'project')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('issue #13: workspace memory pre-step injection composes layers by cwd and freezes per session', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-wsctx-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const contexts = []
    const services = fakeServices('```json\n{"action":"nothing"}\n```')
    services.systemPrompt = { section: () => {}, context: (c) => contexts.push(c) }
    const t = setupPlugin({ turnInterval: 999 }, services)
    assert.equal(contexts.length, 0, 'no runtime-context hermes:memory registration')
    const cwd = '/tmp/proj-alpha'
    await mkdir(join(home, 'memory', 'workspaces', workspaceSlug(cwd)), { recursive: true })
    await writeFile(join(home, 'memory', 'MEMORY.md'), '# MEMORY\n\n§ global fact\n')
    await writeFile(join(home, 'memory', 'workspaces', workspaceSlug(cwd), 'MEMORY.md'),
      `# MEMORY\n${workspaceCwdHeader(cwd)}\n\n§ alpha-specific fact\n`)

    const eventsA = []
    const sessionA = { id: 'ws-alpha', header: { cwd }, snapshotEvents: () => eventsA }
    const agentA = { session: sessionA }
    const first = await preStepMemory(t, sessionA, agentA, 'a-1')
    assert.equal(first.length, 1)
    assert.match(first[0].content[0].text, /§ global fact/)
    assert.match(first[0].content[0].text, /MEMORY · 工作区（\/tmp\/proj-alpha）/)
    assert.match(first[0].content[0].text, /§ alpha-specific fact/)
    for (const message of first) {
      eventsA.push({ type: 'user/message', data: message })
      t.fire(sessionA, { type: 'user/message', data: message })
    }

    await writeFile(join(home, 'memory', 'workspaces', workspaceSlug(cwd), 'MEMORY.md'), '# MEMORY\n\n§ mid-session ws fact\n')
    assert.equal((await preStepMemory(t, sessionA, agentA, 'a-2')).length, 0, 'frozen session ignores mid-session workspace writes')

    const cwdB = '/tmp/proj-beta'
    const sessionB = { id: 'ws-beta', header: { cwd: cwdB }, snapshotEvents: () => [] }
    const nextSession = await preStepMemory(t, sessionB, { session: sessionB }, 'b-1')
    assert.equal(nextSession.length, 1)
    assert.match(nextSession[0].content[0].text, /§ global fact/)
    assert.doesNotMatch(nextSession[0].content[0].text, /alpha-specific fact/)

    const sessionNone = { id: 'ws-none', header: {}, snapshotEvents: () => [] }
    const noCwd = await preStepMemory(t, sessionNone, { session: sessionNone }, 'none-1')
    assert.equal(noCwd.length, 1)
    assert.match(noCwd[0].content[0].text, /§ global fact/)
    assert.doesNotMatch(noCwd[0].content[0].text, /工作区/)

    await rm(join(home, 'memory', 'workspaces', workspaceSlug(cwd), 'MEMORY.md'))
    await mkdir(join(home, 'memory', 'workspaces', workspaceSlug(cwd), 'MEMORY.md'))
    const sessionBroken = { id: 'ws-broken', header: { cwd }, snapshotEvents: () => [] }
    const broken = await preStepMemory(t, sessionBroken, { session: sessionBroken }, 'broken-1')
    assert.equal(broken.length, 1)
    assert.match(broken[0].content[0].text, /§ global fact/)
    assert.doesNotMatch(broken[0].content[0].text, /工作区（/)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('issue #13: memoryEnabled=false disables global and workspace layers while USER still injects', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-wsoff-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const cwd = '/tmp/proj-off'
    await mkdir(join(home, 'memory', 'workspaces', workspaceSlug(cwd)), { recursive: true })
    await writeFile(join(home, 'memory', 'MEMORY.md'), '# MEMORY\n\n§ global off fact\n')
    await writeFile(join(home, 'memory', 'workspaces', workspaceSlug(cwd), 'MEMORY.md'), '# MEMORY\n\n§ ws off fact\n')
    await writeFile(join(home, 'memory', 'USER.md'), '# USER\n\n§ user preference still on\n')

    const userOnly = setupPlugin({ turnInterval: 999, memoryEnabled: false },
      fakeServices('```json\n{"action":"nothing"}\n```'))
    const sessionA = { id: 'ws-off-user', header: { cwd }, snapshotEvents: () => [] }
    const userMsg = await preStepMemory(userOnly, sessionA, { session: sessionA }, 'user-only')
    assert.equal(userMsg.length, 1)
    assert.match(userMsg[0].content[0].text, /§ user preference still on/)
    assert.doesNotMatch(userMsg[0].content[0].text, /global off fact/)
    assert.doesNotMatch(userMsg[0].content[0].text, /ws off fact/)
    assert.doesNotMatch(userMsg[0].content[0].text, /工作区/)

    const allOff = setupPlugin({ turnInterval: 999, memoryEnabled: false, userProfileEnabled: false },
      fakeServices('```json\n{"action":"nothing"}\n```'))
    const sessionB = { id: 'ws-off-all', header: { cwd }, snapshotEvents: () => [] }
    assert.equal((await preStepMemory(allOff, sessionB, { session: sessionB }, 'all-off')).length, 0)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('GET status 聚合工作区库：slug/cwd/chars/entries/items 齐备', async () => {
  const cwd = '/tmp/fake-status-ws'
  const conclusion = JSON.stringify({
    action: 'nothing',
    memory: { action: 'add', store: 'memory', scope: 'project', text: 'status ws fact' },
  })
  const { home, oldHome, t } = await runE2E({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, conclusion, { cwd })
  try {
    const route = t.routes[0]
    const res = fakeRes()
    await route.handler({ method: 'GET', url: '/hermes-loop/api/status' }, res)
    const body = JSON.parse(res.body)
    assert.ok(Array.isArray(body.memory.workspaces), 'status carries the workspaces array')
    assert.equal(body.memory.workspaces.length, 1)
    const ws = body.memory.workspaces[0]
    assert.equal(ws.slug, workspaceSlug(cwd))
    assert.equal(ws.cwd, cwd, 'cwd read back from the file header comment')
    assert.equal(ws.chars, 'status ws fact'.length)
    assert.equal(ws.limit, 2200)
    assert.equal(ws.entries, 1)
    assert.deepEqual(ws.items, ['status ws fact'])
    assert.equal(ws.enabled, true)
    // 全局库不受影响，仍是 0 条
    assert.equal(body.memory.stores.memory.entries, 0)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

// ── issue #7：turn/start abort 后台复盘漏出 unhandledRejection 带崩宿主进程 ──

test('issue #7: agents.create 不再收父 signal；create 期间的 abort 当场 cancel 并安静退出', async () => {
  const cancelled = []
  const agent = {
    session: { seq: 0, events: [] },
    followup() {},
    whenIdle: async () => {},
    cancel(opts) { cancelled.push(opts) },
  }
  let releaseCreate
  const createOpts = []
  // 崩溃形态是进程级 unhandledRejection：挂 canary，跑完后断言零泄漏
  const leaked = []
  const onLeak = (reason) => leaked.push(reason)
  process.on('unhandledRejection', onLeak)
  try {
    const services = {
      agents: {
        create: (opts) => {
          createOpts.push(opts)
          // 模拟创建耗时：resolve 把柄交回测试，复现"创建中途被打断"的窗口
          return new Promise((resolve) => { releaseCreate = () => resolve({ agent, dispose: async () => {} }) })
        },
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'prov', model: 'mdl' }) },
    }
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, services)
    const session = { id: 'session-abort', header: {}, deriveMessages: () => [{ role: 'user', content: 'hi' }] }
    t.fire(session, completedTurn) // 触发阈值 → 复盘启动，卡在 create
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(createOpts.length, 1, 'review is pending inside agents.create')
    assert.equal(createOpts[0].signal, undefined, 'create must not receive the parent signal (issue #7 leak)')
    t.fire(session, { type: 'turn/start' }) // 用户下一条消息 → 前台优先 abort
    releaseCreate() // create 此刻才返回（真实宿主里的时序）
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(cancelled, [{ kind: 'parent' }], 'abort during create must cancel the freshly created agent')
    assert.ok(t.warns.some((m) => m.includes('review for session session-abort aborted')), t.warns.join('|'))
    await new Promise((r) => setImmediate(r))
    assert.equal(leaked.length, 0, `unexpected unhandledRejection: ${leaked.map(String).join('; ')}`)
  } finally {
    process.off('unhandledRejection', onLeak)
  }
})

test('issue #7: notifySourceSession 挂住 session.append 的异步 rejection', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-notice-e2e-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const leaked = []
  const onLeak = (reason) => leaked.push(reason)
  process.on('unhandledRejection', onLeak)
  try {
    // 用 skill 结论：approval 分支的纯 nothing 结论会踩 conclusion.memory.store（另一回事，不掺和）
    const conclusion = '```json\n' + JSON.stringify({ action: 'create', skill: 'notice-skill', description: 'd', body: 'b' }) + '\n```'
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'approval' }, fakeServices(conclusion))
    const session = {
      id: 'session-notice',
      header: {},
      deriveMessages: () => [{ role: 'user', content: 'hi' }],
      // 模拟会话句柄已关闭：同步不抛，promise 异步 reject（sync try/catch 接不住）
      append: () => Promise.reject(new Error('session closed')),
    }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 90))
    assert.ok(t.warns.some((m) => m.includes('source-session notice: session closed')), t.warns.join('|'))
    await new Promise((r) => setImmediate(r))
    assert.equal(leaked.length, 0, `unexpected unhandledRejection: ${leaked.map(String).join('; ')}`)
  } finally {
    process.off('unhandledRejection', onLeak)
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})
