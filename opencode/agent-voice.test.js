import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import definition, * as entry from "./agent-voice.js"

const createOpenCode1Plugin = definition.server
const SCRIPT = fileURLToPath(new URL("../voice/speak_response.py", import.meta.url))

const createdV2 = (sessionID = "session-1", parentID) => ({
  type: "session.created",
  data: { sessionID, parentID },
})

const textV2 = (type, sessionID, messageID, extra = {}) => ({
  type,
  data: { sessionID, assistantMessageID: messageID, ...extra },
})

function fakeSpawn(spoken, invocations, closeCode = 0) {
  return (python, args, options) => {
    invocations.push({ python, args, options })
    const child = new EventEmitter()
    child.stdin = new EventEmitter()
    child.stdin.end = (chunk) => {
      spoken.push(JSON.parse(chunk))
      queueMicrotask(() => child.emit("close", closeCode))
    }
    return child
  }
}

async function runV2(events, prompt = "Say hello", prepare = true) {
  const spoken = []
  const invocations = []
  let markDone
  const done = new Promise((resolve) => { markDone = resolve })
  const promptID = typeof prompt === "object" && prompt?.messageID ? prompt.messageID : "prompt-1"
  const hasOtherInput = events.some((event) =>
    event.type === "session.inbox.enqueued" || event.type === "session.synthetic"
  )
  const prepared = []
  const steps = new Set()
  const delivered = new Set()
  let deliverPrompt = prepare && prompt !== null && !hasOtherInput
  if (prepare) {
    for (const event of events) {
      const messageID = event.data?.assistantMessageID
      const inboxID = event.data?.inboxID
      if (event.type === "session.step.started") {
        steps.add(messageID)
        prepared.push(event)
        continue
      }
      if (event.type === "session.inbox.delivered") {
        delivered.add(inboxID)
        prepared.push(event)
        continue
      }
      if (messageID && !steps.has(messageID) &&
          (event.type === "session.text.started" || event.type === "session.text.ended")) {
        if (deliverPrompt) {
          prepared.push({ type: "session.inbox.delivered", data: { sessionID: "session-1", inboxID: promptID } })
          delivered.add(promptID)
          deliverPrompt = false
        }
        prepared.push({ type: "session.step.started", data: { sessionID: event.data.sessionID, assistantMessageID: messageID } })
        steps.add(messageID)
      }
      prepared.push(event)
      if (prepare && event.type === "session.inbox.enqueued" && inboxID && !delivered.has(inboxID)) {
        prepared.push({ type: "session.inbox.delivered", data: { sessionID: event.data.sessionID, inboxID } })
        delivered.add(inboxID)
      }
    }
  }
  const inputEvents = prepare ? prepared : events
  const ctx = {
    location: { directory: "/work/project" },
    options: {
      env: { platform: process.platform, AGENT_VOICE_PYTHON: "python-test" },
      installConfig: { enabled: true, script: SCRIPT },
      spawnImpl: fakeSpawn(spoken, invocations),
    },
    session: {
      get: async () => { throw new Error("created-session cache should avoid lookup") },
      hook: async (_name, callback) => {
        if (prompt !== null) {
          const admission = typeof prompt === "string"
            ? { sessionID: "session-1", messageID: promptID, prompt: { text: prompt } }
            : { sessionID: "session-1", messageID: promptID, ...prompt }
          callback(admission)
        }
        return { dispose: async () => {} }
      },
    },
    event: {
      subscribe: ({ signal }) => (async function* () {
        try {
          for (const event of inputEvents) {
            if (signal.aborted) return
            yield event
          }
        } finally {
          markDone()
        }
      })(),
    },
  }
  const cleanup = await definition.setup(ctx)
  await done
  await cleanup()
  return { spoken, invocations }
}

async function emitV1(plugin, type, properties) {
  await plugin.event({ event: { type, properties } })
}

async function createdV1(plugin, sessionID = "session-1") {
  await emitV1(plugin, "session.created", { info: { id: sessionID, parentID: null } })
}

async function assistantV1(plugin, messageID, sessionID = "session-1", extra = {}) {
  await emitV1(plugin, "message.updated", {
    info: { id: messageID, sessionID, role: "assistant", ...extra },
  })
}

async function partV1(plugin, messageID, partID, text, roleSessionID = "session-1") {
  await emitV1(plugin, "message.part.updated", {
    sessionID: roleSessionID,
    part: { id: partID, type: "text", messageID, text },
  })
}

test("legacy entry exports only the hybrid default plugin", () => {
  assert.deepEqual(Object.keys(entry), ["default"])
  assert.equal(definition.id, "agent-voice")
  assert.equal(typeof definition.setup, "function")
  assert.equal(typeof definition.server, "function")
})

test("OpenCode 2 joins ordered parts and speaks once after successful turn end", async () => {
  const { spoken, invocations } = await runV2([
    createdV2(),
    { type: "session.execution.started", data: { sessionID: "session-1" } },
    textV2("session.text.started", "session-1", "message-1", { ordinal: 0 }),
    textV2("session.text.delta", "session-1", "message-1", { ordinal: 0, delta: "Hello " }),
    textV2("session.text.started", "session-1", "message-1", { ordinal: 1 }),
    textV2("session.text.delta", "session-1", "message-1", { ordinal: 1, delta: "world" }),
    textV2("session.text.ended", "session-1", "message-1", { ordinal: 0, text: "Hello " }),
    textV2("session.text.ended", "session-1", "message-1", { ordinal: 1, text: "world" }),
    textV2("session.text.started", "session-1", "message-1", { ordinal: 0 }),
    { type: "session.execution.succeeded", data: { sessionID: "session-1" } },
    { type: "session.execution.succeeded", data: { sessionID: "session-1" } },
  ])
  assert.equal(spoken.length, 1)
  assert.deepEqual(spoken[0], {
    last_assistant_message: "Hello \nworld",
    messageID: "message-1",
    sessionID: "session-1",
    cwd: "/work/project",
    lastUserInput: "Say hello",
    background: false,
    backgroundReasons: [],
    source: "opencode",
  })
  assert.equal(invocations[0].python, "python-test")
  assert.deepEqual(invocations[0].args, [SCRIPT])
})

test("OpenCode 2 reads the complete final message, not intermediate status messages", async () => {
  const { spoken } = await runV2([
    createdV2(),
    textV2("session.text.ended", "session-1", "message-status", { ordinal: 0, text: "Subagent launched." }),
    textV2("session.text.started", "session-1", "message-final", { ordinal: 0 }),
    textV2("session.text.delta", "session-1", "message-final", { ordinal: 0, delta: "First sentence. Second sentence." }),
    textV2("session.text.ended", "session-1", "message-final", { ordinal: 0, text: "First sentence. Second sentence." }),
    { type: "session.execution.succeeded", data: { sessionID: "session-1" } },
  ])
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].last_assistant_message, "First sentence. Second sentence.")
  assert.equal(spoken[0].messageID, "message-final")
})

test("OpenCode 2 treats subagent results as continuation of the original user batch", async () => {
  const { spoken } = await runV2([
    createdV2(),
    { type: "session.inbox.enqueued", data: { sessionID: "session-1", inboxID: "original-user", item: { id: "original-user", type: "user", delivery: "steer", payload: { text: "Original prompt" } } } },
    { type: "session.inbox.delivered", data: { sessionID: "session-1", inboxID: "original-user" } },
    { type: "session.execution.started", data: { sessionID: "session-1" } },
    { type: "session.step.started", data: { sessionID: "session-1", assistantMessageID: "message-status" } },
    textV2("session.text.started", "session-1", "message-status", { ordinal: 0 }),
    textV2("session.text.ended", "session-1", "message-status", { ordinal: 0, text: "Subagent launched." }),
    { type: "session.inbox.enqueued", data: { sessionID: "session-1", inboxID: "subagent-result", item: { id: "subagent-result", type: "synthetic", delivery: "steer", payload: { text: "<background-result>Child reply</background-result>", metadata: { source: "subagent" } } } } },
    { type: "session.inbox.delivered", data: { sessionID: "session-1", inboxID: "subagent-result" } },
    { type: "session.step.started", data: { sessionID: "session-1", assistantMessageID: "message-final" } },
    textV2("session.text.started", "session-1", "message-final", { ordinal: 0 }),
    textV2("session.text.ended", "session-1", "message-final", { ordinal: 0, text: "Foreground reply" }),
    { type: "session.execution.succeeded", data: { sessionID: "session-1" } },
  ], null, false)
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].last_assistant_message, "Foreground reply")
  assert.equal(spoken[0].background, false)
  assert.equal(spoken[0].lastUserInput, "Original prompt\n<background-result>Child reply</background-result>")
})

test("OpenCode 2 preserves automation metadata admitted through the prompt hook", async () => {
  const { spoken } = await runV2([
    createdV2(),
    { type: "session.execution.started", data: { sessionID: "session-1" } },
    textV2("session.text.ended", "session-1", "message-auto", { ordinal: 0, text: "Automated reply" }),
    { type: "session.execution.succeeded", data: { sessionID: "session-1" } },
  ], {
    prompt: { text: "Scheduled through prompt hook" },
    metadata: { source: "automation", automation: { id: "auto-hook" } },
  })
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].background, true)
  assert.deepEqual(spoken[0].backgroundReasons, ["automation"])
  assert.equal(spoken[0].lastUserInput, "Scheduled through prompt hook")
})

test("OpenCode 2 classifies root automations before and during execution without sticky markers", async () => {
  const { spoken } = await runV2([
    { type: "session.created", data: { sessionID: "session-1", location: { directory: "/work/automation" } } },
    { type: "session.synthetic", data: { sessionID: "session-1", text: "Scheduled one", metadata: { source: "automation", automation: { id: "auto-1" } } } },
    { type: "session.execution.started", data: { sessionID: "session-1" } },
    textV2("session.text.ended", "session-1", "message-auto-1", { ordinal: 0, text: "Auto one" }),
    { type: "session.execution.succeeded", data: { sessionID: "session-1" } },
    { type: "session.inbox.enqueued", data: { sessionID: "session-1", inboxID: "user-1", item: { id: "user-1", type: "user", payload: { text: "Genuine one" } } } },
    { type: "session.execution.started", data: { sessionID: "session-1" } },
    { type: "session.synthetic", data: { sessionID: "session-1", text: "Scheduled two", metadata: { source: "automation", automation: { id: "auto-2" } } } },
    textV2("session.text.ended", "session-1", "message-auto-2", { ordinal: 0, text: "Auto two" }),
    { type: "session.execution.succeeded", data: { sessionID: "session-1" } },
    { type: "session.inbox.enqueued", data: { sessionID: "session-1", inboxID: "user-2", item: { id: "user-2", type: "user", payload: { text: "Genuine two" } } } },
    textV2("session.text.ended", "session-1", "message-root", { ordinal: 0, text: "Root reply" }),
    { type: "session.execution.succeeded", data: { sessionID: "session-1" } },
  ])
  assert.equal(spoken.length, 3)
  assert.equal(spoken[0].background, true)
  assert.deepEqual(spoken[0].backgroundReasons, ["automation"])
  assert.equal(spoken[0].lastUserInput, "Scheduled one")
  assert.equal(spoken[1].background, true)
  assert.equal(spoken[1].lastUserInput, "Genuine one\nScheduled two")
  assert.equal(spoken[2].background, false)
  assert.deepEqual(spoken[2].backgroundReasons, [])
  assert.equal(spoken[2].lastUserInput, "Genuine two")
  assert.equal(spoken[2].cwd, "/work/automation")
})

test("OpenCode 2 keeps coalesced foreground and automation replies in their own batches", async () => {
  const { spoken } = await runV2([
    createdV2(),
    { type: "session.inbox.enqueued", data: { sessionID: "session-1", inboxID: "foreground-input", item: { id: "foreground-input", type: "user", delivery: "steer", payload: { text: "Foreground prompt" } } } },
    { type: "session.inbox.delivered", data: { sessionID: "session-1", inboxID: "foreground-input" } },
    { type: "session.execution.started", data: { sessionID: "session-1" } },
    { type: "session.step.started", data: { sessionID: "session-1", assistantMessageID: "foreground-status" } },
    textV2("session.text.started", "session-1", "foreground-status", { ordinal: 0 }),
    textV2("session.text.ended", "session-1", "foreground-status", { ordinal: 0, text: "Subagent launched." }),
    { type: "session.step.started", data: { sessionID: "session-1", assistantMessageID: "foreground-final" } },
    textV2("session.text.started", "session-1", "foreground-final", { ordinal: 0 }),
    textV2("session.text.ended", "session-1", "foreground-final", { ordinal: 0, text: "Foreground reply" }),
    { type: "session.inbox.enqueued", data: { sessionID: "session-1", inboxID: "automation-input", item: { id: "automation-input", type: "synthetic", delivery: "queue", payload: { text: "Automation prompt", metadata: { source: "automation", automation: { id: "auto-1" } } } } } },
    { type: "session.inbox.delivered", data: { sessionID: "session-1", inboxID: "automation-input" } },
    { type: "session.step.started", data: { sessionID: "session-1", assistantMessageID: "automation-final" } },
    textV2("session.text.started", "session-1", "automation-final", { ordinal: 0 }),
    textV2("session.text.ended", "session-1", "automation-final", { ordinal: 0, text: "Automation reply" }),
    { type: "session.execution.succeeded", data: { sessionID: "session-1" } },
  ], null, false)
  assert.equal(spoken.length, 2)
  assert.equal(spoken[0].last_assistant_message, "Foreground reply")
  assert.equal(spoken[0].background, false)
  assert.equal(spoken[0].lastUserInput, "Foreground prompt")
  assert.equal(spoken[1].last_assistant_message, "Automation reply")
  assert.equal(spoken[1].background, true)
  assert.deepEqual(spoken[1].backgroundReasons, ["automation"])
  assert.equal(spoken[1].lastUserInput, "Automation prompt")
})

test("OpenCode 2 removes cancelled inbox provenance", async () => {
  const { spoken } = await runV2([
    createdV2(),
    { type: "session.inbox.enqueued", data: { sessionID: "session-1", inboxID: "cancel-me", item: { id: "cancel-me", type: "synthetic", delivery: "queue", payload: { text: "Cancelled automation", metadata: { source: "automation" } } } } },
    { type: "session.inbox.cancelled", data: { sessionID: "session-1", inboxID: "cancel-me" } },
    { type: "session.inbox.enqueued", data: { sessionID: "session-1", inboxID: "user-ok", item: { id: "user-ok", type: "user", delivery: "steer", payload: { text: "Genuine prompt" } } } },
    { type: "session.inbox.delivered", data: { sessionID: "session-1", inboxID: "user-ok" } },
    { type: "session.execution.started", data: { sessionID: "session-1" } },
    { type: "session.step.started", data: { sessionID: "session-1", assistantMessageID: "message-ok" } },
    textV2("session.text.started", "session-1", "message-ok", { ordinal: 0 }),
    textV2("session.text.ended", "session-1", "message-ok", { ordinal: 0, text: "Visible reply" }),
    { type: "session.execution.succeeded", data: { sessionID: "session-1" } },
  ], null, false)
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].background, false)
  assert.equal(spoken[0].lastUserInput, "Genuine prompt")
})

test("OpenCode 2 marks subagents as background and drops failed turns", async () => {
  const { spoken } = await runV2([
    createdV2("child-1", "root-1"),
    textV2("session.text.ended", "child-1", "message-child", { ordinal: 0, text: "Child reply" }),
    { type: "session.execution.succeeded", data: { sessionID: "child-1" } },
    createdV2("session-2"),
    textV2("session.text.ended", "session-2", "message-2", { ordinal: 0, text: "Do not speak" }),
    { type: "session.execution.failed", data: { sessionID: "session-2" } },
    { type: "session.execution.succeeded", data: { sessionID: "session-2" } },
  ])
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].background, true)
})

test("OpenCode 2 clears failed-run provenance before the next genuine turn", async () => {
  const { spoken } = await runV2([
    createdV2(),
    { type: "session.execution.started", data: { sessionID: "session-1" } },
    { type: "session.step.started", data: { sessionID: "session-1", assistantMessageID: "failed-step" } },
    { type: "session.synthetic", data: { sessionID: "session-1", text: "Stale synthetic automation", metadata: { source: "automation" } } },
    { type: "session.inbox.enqueued", data: { sessionID: "session-1", inboxID: "failed-automation", item: { id: "failed-automation", type: "synthetic", delivery: "queue", payload: { text: "Stale queued automation", metadata: { source: "automation" } } } } },
    { type: "session.inbox.delivered", data: { sessionID: "session-1", inboxID: "failed-automation" } },
    { type: "session.execution.failed", data: { sessionID: "session-1" } },
    { type: "session.inbox.enqueued", data: { sessionID: "session-1", inboxID: "real-user", item: { id: "real-user", type: "user", payload: { text: "Genuine prompt" } } } },
    { type: "session.inbox.delivered", data: { sessionID: "session-1", inboxID: "real-user" } },
    { type: "session.execution.started", data: { sessionID: "session-1" } },
    { type: "session.step.started", data: { sessionID: "session-1", assistantMessageID: "genuine-step" } },
    textV2("session.text.started", "session-1", "genuine-step", { ordinal: 0 }),
    textV2("session.text.ended", "session-1", "genuine-step", { ordinal: 0, text: "Genuine reply" }),
    { type: "session.execution.succeeded", data: { sessionID: "session-1" } },
  ], null, false)
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].last_assistant_message, "Genuine reply")
  assert.equal(spoken[0].background, false)
  assert.deepEqual(spoken[0].backgroundReasons, [])
  assert.equal(spoken[0].lastUserInput, "Genuine prompt")
})

test("OpenCode 1 joins text parts and reads the user prompt from parts", async () => {
  const spoken = []
  const plugin = await createOpenCode1Plugin(
    { directory: "/work/project", client: {} },
    { idleSettleMs: 0, speak: async (payload) => { spoken.push(payload); return true } }
  )
  await createdV1(plugin)
  await emitV1(plugin, "message.updated", {
    info: { id: "message-user", sessionID: "session-1", role: "user" },
  })
  await partV1(plugin, "message-user", "user-part", "Next prompt")
  await assistantV1(plugin, "message-1")
  await partV1(plugin, "message-1", "part-1", "Complete")
  await partV1(plugin, "message-1", "part-2", "final reply")
  await partV1(plugin, "message-1", "part-1", "Complete final")
  await emitV1(plugin, "session.idle", { sessionID: "session-1" })
  await emitV1(plugin, "session.idle", { sessionID: "session-1" })
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].last_assistant_message, "Complete final\nfinal reply")
  assert.equal(spoken[0].messageID, "message-1")
  assert.equal(spoken[0].background, false)
  assert.equal(spoken[0].lastUserInput, "Next prompt")
  await plugin.dispose()
})

test("OpenCode 1 marks automation parts and resets on a genuine user turn", async () => {
  const spoken = []
  const plugin = await createOpenCode1Plugin(
    { directory: "/work/plugin", client: {} },
    { idleSettleMs: 0, speak: async (payload) => { spoken.push(payload); return true } }
  )
  await createdV1(plugin)
  await emitV1(plugin, "message.updated", {
    info: {
      id: "automation-user",
      sessionID: "session-1",
      role: "user",
      text: "Scheduled prompt",
      metadata: { source: "automation", automation: { id: "auto-1" } },
    },
  })
  await emitV1(plugin, "message.part.updated", {
    sessionID: "session-1",
    part: {
      id: "automation-part",
      type: "text",
      messageID: "automation-user",
      text: "Scheduled prompt",
      synthetic: true,
      metadata: { source: "automation", automation: { id: "auto-1" } },
    },
  })
  await assistantV1(plugin, "message-auto-reply")
  await partV1(plugin, "message-auto-reply", "part-auto-reply", "Automated reply")
  await emitV1(plugin, "session.idle", { sessionID: "session-1" })
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].background, true)
  assert.deepEqual(spoken[0].backgroundReasons, ["automation"])
  assert.equal(spoken[0].lastUserInput, "Scheduled prompt")

  await emitV1(plugin, "message.updated", {
    info: { id: "genuine-user", sessionID: "session-1", role: "user", text: "Genuine prompt" },
  })
  await assistantV1(plugin, "message-genuine-reply")
  await partV1(plugin, "message-genuine-reply", "part-genuine-reply", "Genuine reply")
  await emitV1(plugin, "session.idle", { sessionID: "session-1" })
  assert.equal(spoken.length, 2)
  assert.equal(spoken[1].background, false)
  assert.equal(spoken[1].lastUserInput, "Genuine prompt")
  await plugin.dispose()
})

test("OpenCode 1 drops failed partial replies and allows a later successful reply", async () => {
  const spoken = []
  const plugin = await createOpenCode1Plugin(
    { directory: "/work/project", client: {} },
    { idleSettleMs: 0, speak: async (payload) => { spoken.push(payload); return true } }
  )
  await createdV1(plugin)
  await assistantV1(plugin, "message-error")
  await partV1(plugin, "message-error", "part-error", "Partial")
  await emitV1(plugin, "session.error", { sessionID: "session-1" })
  await emitV1(plugin, "session.idle", { sessionID: "session-1" })
  await assistantV1(plugin, "message-failed")
  await partV1(plugin, "message-failed", "part-failed", "Failed partial")
  await assistantV1(plugin, "message-failed", "session-1", { error: { message: "failed" } })
  await emitV1(plugin, "session.idle", { sessionID: "session-1" })
  assert.equal(spoken.length, 0)

  await emitV1(plugin, "message.updated", {
    info: { id: "recovery-user-turn", sessionID: "session-1", role: "user" },
  })
  await assistantV1(plugin, "message-recovered")
  await partV1(plugin, "message-recovered", "part-recovered", "Recovered reply")
  await emitV1(plugin, "session.idle", { sessionID: "session-1" })
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].last_assistant_message, "Recovered reply")
  await plugin.dispose()
})

test("OpenCode 1 settle window cancels idle-error and latches failed sessions", async () => {
  const spoken = []
  const plugin = await createOpenCode1Plugin(
    { directory: "/work/project", client: {} },
    { idleSettleMs: 20, speak: async (payload) => { spoken.push(payload); return true } }
  )
  await createdV1(plugin)
  await assistantV1(plugin, "message-idle-error")
  await partV1(plugin, "message-idle-error", "part-idle-error", "Partial")
  await emitV1(plugin, "session.idle", { sessionID: "session-1" })
  await emitV1(plugin, "session.error", { sessionID: "session-1" })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(spoken.length, 0)

  await assistantV1(plugin, "message-after-error")
  await partV1(plugin, "message-after-error", "part-after-error", "Must not rebuild")
  await emitV1(plugin, "session.idle", { sessionID: "session-1" })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(spoken.length, 0)

  await emitV1(plugin, "message.updated", {
    info: { id: "new-user-turn", sessionID: "session-1", role: "user" },
  })
  await assistantV1(plugin, "message-new-turn")
  await partV1(plugin, "message-new-turn", "part-new-turn", "New turn reply")
  await emitV1(plugin, "session.idle", { sessionID: "session-1" })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].last_assistant_message, "New turn reply")
  await plugin.dispose()
})

test("OpenCode 1 quick follow-ups flush rather than drop a pending reply", async () => {
  const spoken = []
  const plugin = await createOpenCode1Plugin(
    { directory: "/work/project", client: {} },
    { idleSettleMs: 20, speak: async (payload) => { spoken.push(payload); return true } }
  )
  await createdV1(plugin)
  await assistantV1(plugin, "message-first")
  await partV1(plugin, "message-first", "part-first", "First reply")
  await emitV1(plugin, "session.idle", { sessionID: "session-1" })
  await emitV1(plugin, "message.updated", {
    info: { id: "quick-follow-up", sessionID: "session-1", role: "user" },
  })
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].last_assistant_message, "First reply")

  await assistantV1(plugin, "message-second")
  await partV1(plugin, "message-second", "part-second", "Second reply")
  await emitV1(plugin, "session.idle", { sessionID: "session-1" })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(spoken.length, 2)
  assert.equal(spoken[1].last_assistant_message, "Second reply")
  await plugin.dispose()
})

test("voice hook sends JSON without a shell and drain waits for process close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-voice-opencode-test-"))
  try {
    const script = join(dir, "speak_response.py")
    writeFileSync(script, "# test double\n")
    const invocations = []
    const spoken = []
    let child
    const plugin = await createOpenCode1Plugin(
      { directory: "/work/project", client: {} },
      {
        idleSettleMs: 0,
        env: { platform: process.platform, AGENT_VOICE_PYTHON: "python-test" },
        installConfig: { enabled: true, script },
        spawnImpl: (python, args, options) => {
          invocations.push({ python, args, options })
          child = new EventEmitter()
          child.stdin = new EventEmitter()
          child.stdin.end = (chunk) => spoken.push(JSON.parse(chunk))
          return child
        },
      }
    )
    await createdV1(plugin)
    await assistantV1(plugin, "message-1")
    await partV1(plugin, "message-1", "part-1", "Hello; $(not-a-shell)")
    let idleSettled = false
    const idle = emitV1(plugin, "session.idle", { sessionID: "session-1" }).then(() => {
      idleSettled = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(idleSettled, false)
    child.emit("close", 0)
    await idle
    await plugin.dispose()

    assert.equal(invocations[0].python, "python-test")
    assert.deepEqual(invocations[0].args, [script])
    assert.equal(invocations[0].options.windowsHide, true)
    assert.deepEqual(invocations[0].options.stdio, ["pipe", "ignore", "ignore"])
    assert.equal(spoken[0].last_assistant_message, "Hello; $(not-a-shell)")
    assert.equal(spoken[0].messageID, "message-1")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("disabled integration never spawns a voice hook", async () => {
  let spawned = false
  const plugin = await createOpenCode1Plugin(
    { directory: "/work/project", client: {} },
    {
      idleSettleMs: 0,
      installConfig: { enabled: false, script: "/missing/speak_response.py" },
      spawnImpl: () => { spawned = true; throw new Error("must not spawn") },
    }
  )
  await createdV1(plugin)
  await assistantV1(plugin, "message-1")
  await partV1(plugin, "message-1", "part-1", "Hello")
  await emitV1(plugin, "session.idle", { sessionID: "session-1" })
  await plugin.dispose()
  assert.equal(spawned, false)
})
