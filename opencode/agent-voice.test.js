import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  createOpenCode1Plugin,
  createOpenCode2Handler,
  resolveVoiceConfig,
  speakReply,
} from "./agent-voice.js"

const createdV2 = (sessionID = "session-1", parentID) => ({
  type: "session.created",
  data: { sessionID, parentID },
})

const textV2 = (type, sessionID, messageID, extra = {}) => ({
  type,
  data: { sessionID, assistantMessageID: messageID, ...extra },
})

test("OpenCode 2 speaks the complete reply once, only after successful turn end", async () => {
  const spoken = []
  const ctx = {
    location: { directory: "/work/project" },
    session: { get: async () => { throw new Error("created-session cache should avoid lookup") } },
  }
  const { handleEvent, handlePrompt } = createOpenCode2Handler(ctx, async (payload) => {
    spoken.push(payload)
    return true
  })
  handlePrompt({ sessionID: "session-1", prompt: { text: "Say hello" } })
  await handleEvent(createdV2())
  await handleEvent({ type: "session.execution.started", data: { sessionID: "session-1" } })
  await handleEvent(textV2("session.text.started", "session-1", "message-1"))
  await handleEvent(textV2("session.text.delta", "session-1", "message-1", { delta: "Hello " }))
  await handleEvent(textV2("session.text.delta", "session-1", "message-1", { delta: "world" }))
  await handleEvent(textV2("session.text.ended", "session-1", "message-1", { text: "Hello world" }))
  assert.equal(spoken.length, 0)
  await handleEvent({ type: "session.execution.succeeded", data: { sessionID: "session-1" } })
  await handleEvent({ type: "session.execution.succeeded", data: { sessionID: "session-1" } })
  assert.equal(spoken.length, 1)
  assert.deepEqual(spoken[0], {
    last_assistant_message: "Hello world",
    messageID: "message-1",
    sessionID: "session-1",
    cwd: "/work/project",
    lastUserInput: "Say hello",
    background: false,
    source: "opencode",
  })
})

test("OpenCode 2 marks subagents as background and drops failed turns", async () => {
  const spoken = []
  const ctx = { session: { get: async () => { throw new Error("not needed") } } }
  const { handleEvent } = createOpenCode2Handler(ctx, async (payload) => {
    spoken.push(payload)
    return true
  })
  await handleEvent(createdV2("child-1", "root-1"))
  await handleEvent(textV2("session.text.ended", "child-1", "message-child", { text: "Child reply" }))
  await handleEvent({ type: "session.execution.succeeded", data: { sessionID: "child-1" } })
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].background, true)

  await handleEvent(createdV2("session-2"))
  await handleEvent(textV2("session.text.ended", "session-2", "message-2", { text: "Do not speak" }))
  await handleEvent({ type: "session.execution.failed", data: { sessionID: "session-2" } })
  await handleEvent({ type: "session.execution.succeeded", data: { sessionID: "session-2" } })
  assert.equal(spoken.length, 1)
})

test("OpenCode 1 uses accumulated assistant text and ignores user parts", async () => {
  const spoken = []
  const plugin = await createOpenCode1Plugin(
    { directory: "/work/project", client: {} },
    { speak: async (payload) => { spoken.push(payload); return true } }
  )
  await plugin.event({ event: {
    type: "session.created",
    properties: { info: { id: "session-1", parentID: null } },
  } })
  await plugin.event({ event: {
    type: "message.updated",
    properties: { info: { id: "message-1", sessionID: "session-1", role: "assistant" } },
  } })
  await plugin.event({ event: {
    type: "message.part.updated",
    properties: { sessionID: "session-1", part: { type: "text", messageID: "message-1", text: "Final reply" } },
  } })
  await plugin.event({ event: {
    type: "message.updated",
    properties: { info: { id: "message-user", sessionID: "session-1", role: "user", text: "Next prompt" } },
  } })
  await plugin.event({ event: {
    type: "message.part.updated",
    properties: { sessionID: "session-1", part: { type: "text", messageID: "message-user", text: "Next prompt" } },
  } })
  assert.equal(spoken.length, 0)

  await plugin.event({ event: {
    type: "message.updated",
    properties: { info: { id: "message-2", sessionID: "session-1", role: "assistant" } },
  } })
  await plugin.event({ event: {
    type: "message.part.updated",
    properties: { sessionID: "session-1", part: { type: "text", messageID: "message-2", text: "Draft" } },
  } })
  await plugin.event({ event: {
    type: "message.part.updated",
    properties: { sessionID: "session-1", part: { type: "text", messageID: "message-2", text: "Complete final reply" } },
  } })
  await plugin.event({ event: { type: "session.idle", properties: { sessionID: "session-1" } } })
  await plugin.event({ event: { type: "session.idle", properties: { sessionID: "session-1" } } })
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].last_assistant_message, "Complete final reply")
  assert.equal(spoken[0].messageID, "message-2")
  assert.equal(spoken[0].background, false)
  assert.equal(spoken[0].lastUserInput, "Next prompt")
  await plugin.dispose()
})

test("voice config honors explicit script and Python overrides", () => {
  const config = resolveVoiceConfig(
    {},
    {
      platform: "win32",
      AGENT_VOICE_SCRIPT: "C:\\Voice\\speak_response.py",
      AGENT_VOICE_PYTHON: "C:\\Voice\\.venv\\Scripts\\python.exe",
    },
    { enabled: true, voiceDir: "C:\\Voice" }
  )
  assert.equal(config.script, "C:\\Voice\\speak_response.py")
  assert.equal(config.python, "C:\\Voice\\.venv\\Scripts\\python.exe")
  assert.equal(config.enabled, true)
  assert.equal(resolveVoiceConfig({}, {}, { enabled: false }).enabled, false)
})

test("speakReply sends JSON over stdin without a shell", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-voice-opencode-test-"))
  try {
    const script = join(dir, "speak_response.py")
    writeFileSync(script, "# test double\n")
    let invocation
    let received = ""
    const child = new EventEmitter()
    child.stdin = new EventEmitter()
    child.stdin.end = (chunk, callback) => {
      received += chunk
      callback()
    }
    const result = await speakReply(
      { last_assistant_message: "Hello; $(not-a-shell)", messageID: "message-1" },
      {
        env: { platform: process.platform, AGENT_VOICE_PYTHON: "python-test" },
        installConfig: { enabled: true, voiceDir: dir, script },
        spawnImpl: (python, args, options) => {
          invocation = { python, args, options }
          return child
        },
      }
    )
    assert.equal(result, true)
    assert.equal(invocation.python, "python-test")
    assert.deepEqual(invocation.args, [script])
    assert.equal(invocation.options.windowsHide, true)
    assert.deepEqual(invocation.options.stdio, ["pipe", "ignore", "ignore"])
    assert.deepEqual(JSON.parse(received), {
      last_assistant_message: "Hello; $(not-a-shell)",
      messageID: "message-1",
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("speakReply does not spawn when the integration is disabled", async () => {
  let spawned = false
  const result = await speakReply(
    { last_assistant_message: "Hello" },
    {
      installConfig: { enabled: false, script: "/missing/speak_response.py" },
      spawnImpl: () => { spawned = true; throw new Error("must not spawn") },
    }
  )
  assert.equal(result, false)
  assert.equal(spawned, false)
})
