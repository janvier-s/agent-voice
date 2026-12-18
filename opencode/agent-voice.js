import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const MAX_TRACKED = 128
const BUNDLED_SCRIPT = fileURLToPath(new URL("../voice/speak_response.py", import.meta.url))
const BUNDLED_VOICE_DIR = dirname(BUNDLED_SCRIPT)
let warnedMissingScript = false

function remember(map, key, value) {
  if (!key) return value
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_TRACKED) map.delete(map.keys().next().value)
  return value
}

function inputData(input) {
  return input?.data ?? input?.properties ?? {}
}

function sessionIDOf(data) {
  return data?.sessionID ?? data?.info?.sessionID ?? data?.part?.sessionID ?? ""
}

function readInstallConfig() {
  try {
    const value = JSON.parse(readFileSync(new URL("./agent-voice.config.json", import.meta.url), "utf8"))
    return value && typeof value === "object" ? value : {}
  } catch {
    return {}
  }
}

function venvPython(voiceDir, platform) {
  return platform === "win32"
    ? join(voiceDir, ".venv", "Scripts", "python.exe")
    : join(voiceDir, ".venv", "bin", "python")
}

function resolveVoiceConfig(options = {}, env = process.env, installConfig = readInstallConfig()) {
  const voiceDir = options.voiceDir || env.AGENT_VOICE_VOICE_DIR || installConfig.voiceDir || BUNDLED_VOICE_DIR
  const platform = env.platform || process.platform
  const venv = venvPython(voiceDir, platform)
  return {
    enabled: options.enabled ?? installConfig.enabled ?? true,
    voiceDir,
    script: options.script || env.AGENT_VOICE_SCRIPT || installConfig.script || join(voiceDir, "speak_response.py"),
    python: options.python || env.AGENT_VOICE_PYTHON || (existsSync(venv) ? venv : (platform === "win32" ? "python" : "python3")),
  }
}

async function speakReply(payload, options = {}) {
  const {
    spawnImpl = spawn,
    env = process.env,
    installConfig,
    ...configOptions
  } = options
  try {
    const config = resolveVoiceConfig(configOptions, env, installConfig)
    if (config.enabled === false || !config.script || !existsSync(config.script)) {
      if (config.enabled !== false && config.script && !warnedMissingScript) {
        warnedMissingScript = true
        console.warn(`[agent-voice] Voice script not found: ${config.script}`)
      }
      return false
    }
    const child = spawnImpl(config.python, [config.script], {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    })
    await new Promise((resolve, reject) => {
      let settled = false
      const finish = (error) => {
        if (settled) return
        settled = true
        if (error) reject(error)
        else resolve()
      }
      child.once("error", finish)
      child.stdin.once("error", finish)
      child.once("close", (code, signal) => {
        if (code === 0) finish()
        else finish(new Error(`Voice hook exited with code ${code ?? "unknown"}${signal ? ` (${signal})` : ""}`))
      })
      child.stdin.end(JSON.stringify(payload))
    })
    return true
  } catch (error) {
    console.warn(`[agent-voice] Could not start voice readback: ${error?.message || String(error)}`)
    return false
  }
}

function createSpeaker(options = {}) {
  let queue = Promise.resolve()
  const speak = (payload) => {
    const result = queue.then(() => speakReply(payload, options)).catch(() => false)
    queue = result.then(() => undefined)
    return result
  }
  speak.drain = () => queue
  return speak
}

async function sessionInfo(ctx, sessionID, v2) {
  if (!sessionID) return null
  if (v2) {
    try {
      const result = await ctx.session.get({ sessionID })
      return result?.data ?? result ?? null
    } catch {
      return null
    }
  }
  const get = ctx?.client?.session?.get
  if (typeof get !== "function") return null
  try {
    const result = await get.call(ctx.client.session, { path: { id: sessionID } })
    const info = result?.data ?? result
    if (info) return info
  } catch {
    // Try the other SDK generation below.
  }
  try {
    const result = await get.call(ctx.client.session, { sessionID })
    return result?.data ?? result ?? null
  } catch {
    return null
  }
}

function isAutomationMetadata(metadata) {
  return metadata?.source === "automation" || Boolean(metadata?.automation)
}

async function sessionRecord(ctx, sessionID, v2, roots) {
  if (roots.has(sessionID)) return roots.get(sessionID)
  const info = await sessionInfo(ctx, sessionID, v2)
  if (!info) return { root: false, info: null }
  return remember(roots, sessionID, { root: !info.parentID, info })
}

function rememberCreatedSession(data, roots) {
  const info = data?.info ?? data
  const sessionID = info?.sessionID ?? info?.id ?? data?.sessionID
  if (sessionID) remember(roots, sessionID, { root: !info?.parentID, info })
}

async function replyPayload(ctx, data, latest, prompts, roots, backgroundBySession, v2) {
  const sessionID = latest.sessionID
  const record = await sessionRecord(ctx, sessionID, v2, roots)
  const backgroundReasons = []
  if (!record.root) backgroundReasons.push(record.info ? "child-session" : "unknown-session")
  const turnReason = backgroundBySession.get(sessionID)
  if (turnReason) backgroundReasons.push(turnReason)
  if (isAutomationMetadata(record.info?.metadata)) backgroundReasons.push("automation")
  return {
    last_assistant_message: latest.text,
    messageID: latest.messageID,
    sessionID,
    cwd: record.info?.location?.directory || data?.cwd || ctx?.location?.directory || ctx?.directory || "",
    lastUserInput: prompts.get(sessionID) || "",
    background: backgroundReasons.length > 0,
    backgroundReasons: [...new Set(backgroundReasons)],
    source: "opencode",
  }
}

function createOpenCode2Handler(ctx, speak) {
  const roots = new Map()
  const backgroundBySession = new Map()
  const prompts = new Map()
  const latestBySession = new Map()
  const currentMessageBySession = new Map()
  const partsByMessage = new Map()

  const ordinalOf = (data) => {
    const ordinal = Number(data?.ordinal)
    return Number.isFinite(ordinal) ? ordinal : 0
  }

  const partText = (messageID, ordinal) => partsByMessage.get(messageID)?.get(ordinal) ?? ""

  const setPart = (sessionID, messageID, ordinal, text) => {
    if (!sessionID || !messageID || typeof text !== "string") return
    let parts = partsByMessage.get(messageID)
    if (!parts) {
      parts = new Map()
      remember(partsByMessage, messageID, parts)
    }
    parts.set(ordinal, text)
    if (!currentMessageBySession.has(sessionID)) {
      remember(currentMessageBySession, sessionID, messageID)
    }
    if (currentMessageBySession.get(sessionID) !== messageID) return
    const fullText = [...parts.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, part]) => part)
      .join("\n")
    remember(latestBySession, sessionID, { sessionID, messageID, text: fullText })
  }

  const handlePrompt = (event) => {
    const sessionID = event?.sessionID
    const text = event?.prompt?.text
    if (isAutomationMetadata(event?.metadata)) {
      remember(backgroundBySession, sessionID, "automation")
    } else {
      backgroundBySession.delete(sessionID)
    }
    if (sessionID && typeof text === "string") remember(prompts, sessionID, text)
  }

  const handleEvent = async (input) => {
    const type = input?.type
    const data = inputData(input)
    const sessionID = sessionIDOf(data)
    if (type === "session.created") {
      rememberCreatedSession(data, roots)
      return
    }
    if (type === "session.synthetic" || type === "session.inbox.enqueued") {
      const item = data?.item
      const payload = item?.payload
      const metadata = data?.metadata ?? payload?.metadata ?? item?.metadata
      const text = data?.text ?? payload?.text
      if (isAutomationMetadata(metadata)) {
        remember(backgroundBySession, sessionID, "automation")
        if (typeof text === "string") remember(prompts, sessionID, text)
      } else if (item?.type === "user") {
        backgroundBySession.delete(sessionID)
        if (typeof text === "string") remember(prompts, sessionID, text)
      }
      return
    }
    if (type === "session.execution.started") {
      latestBySession.delete(sessionID)
      currentMessageBySession.delete(sessionID)
      return
    }
    if (type === "session.execution.failed" || type === "session.execution.interrupted") {
      backgroundBySession.delete(sessionID)
      latestBySession.delete(sessionID)
      currentMessageBySession.delete(sessionID)
      return
    }
    if (type === "session.text.started") {
      const messageID = data.assistantMessageID
      const ordinal = ordinalOf(data)
      remember(currentMessageBySession, sessionID, messageID)
      // Replayed starts must not erase a completed part snapshot.
      if (!partsByMessage.get(messageID)?.has(ordinal)) {
        setPart(sessionID, messageID, ordinal, "")
      }
      return
    }
    if (type === "session.text.delta") {
      const messageID = data.assistantMessageID
      const ordinal = ordinalOf(data)
      if (typeof data.delta !== "string") return
      setPart(sessionID, messageID, ordinal, partText(messageID, ordinal) + data.delta)
      return
    }
    if (type === "session.text.ended") {
      const messageID = data.assistantMessageID
      const ordinal = ordinalOf(data)
      const text = typeof data.text === "string" ? data.text : partText(messageID, ordinal)
      setPart(sessionID, messageID, ordinal, text)
      return
    }
    if (type !== "session.execution.succeeded") return
    const latest = latestBySession.get(sessionID)
    latestBySession.delete(sessionID)
    currentMessageBySession.delete(sessionID)
    if (!latest?.text?.trim()) {
      backgroundBySession.delete(sessionID)
      return
    }
    try {
      const payload = await replyPayload(ctx, data, latest, prompts, roots, backgroundBySession, true)
      await speak(payload)
    } finally {
      backgroundBySession.delete(sessionID)
    }
  }

  return { handleEvent, handlePrompt }
}

function messageText(info) {
  if (typeof info?.text === "string") return info.text
  const content = info?.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part) => typeof part === "string" ? part : part?.text || "").filter(Boolean).join("\n")
}

async function createOpenCode1Plugin(ctx, options = {}) {
  const speak = options.speak || createSpeaker(options)
  const idleSettleMs = Number.isFinite(options.idleSettleMs) ? Math.max(0, options.idleSettleMs) : 250
  const roots = new Map()
  const backgroundBySession = new Map()
  const prompts = new Map()
  const roles = new Map()
  const latestBySession = new Map()
  const currentMessageBySession = new Map()
  const partsByMessage = new Map()
  const failedMessages = new Map()
  const failedSessions = new Map()
  const pendingIdle = new Map()
  let disposed = false

  const cancelIdle = (sessionID) => {
    const timer = pendingIdle.get(sessionID)
    if (timer) clearTimeout(timer)
    pendingIdle.delete(sessionID)
  }

  const storePart = (messageID, part) => {
    let parts = partsByMessage.get(messageID)
    if (!parts) {
      parts = new Map()
      remember(partsByMessage, messageID, parts)
    }
    // Map insertion order preserves part order while streaming updates replace text in place.
    parts.set(part.id ?? part.partID ?? 0, part.text)
    return [...parts.values()].join("\n")
  }

  const speakLatest = async (sessionID, data) => {
    if (disposed || failedSessions.has(sessionID)) return
    const latest = latestBySession.get(sessionID)
    latestBySession.delete(sessionID)
    currentMessageBySession.delete(sessionID)
    if (!latest?.text?.trim()) {
      backgroundBySession.delete(sessionID)
      return
    }
    try {
      const payload = await replyPayload(ctx, data, latest, prompts, roots, backgroundBySession, false)
      await speak(payload)
    } finally {
      backgroundBySession.delete(sessionID)
    }
  }

  const handleEvent = async ({ event }) => {
    if (disposed || !event?.type) return
    const data = inputData(event)
    const type = event.type
    const sessionID = sessionIDOf(data)
    if (type === "session.created") {
      cancelIdle(sessionID)
      failedSessions.delete(sessionID)
      rememberCreatedSession(data, roots)
      return
    }
    if (type === "session.error") {
      backgroundBySession.delete(sessionID)
      remember(failedSessions, sessionID, true)
      cancelIdle(sessionID)
      latestBySession.delete(sessionID)
      currentMessageBySession.delete(sessionID)
      return
    }
    if (type === "message.updated") {
      const info = data.info ?? {}
      if (info.id && info.role) remember(roles, info.id, { role: info.role, sessionID })
      const automation = isAutomationMetadata(info.metadata)
      if (automation) {
        remember(backgroundBySession, sessionID, "automation")
        const text = messageText(info)
        if (text) remember(prompts, sessionID, text)
      }
      if (info.role === "assistant" && info.id) {
        remember(currentMessageBySession, sessionID, info.id)
        if (info.error) {
          cancelIdle(sessionID)
          remember(failedMessages, info.id, true)
          latestBySession.delete(sessionID)
        } else {
          failedMessages.delete(info.id)
        }
      }
      if (info.role === "user") {
        const hadPendingReply = pendingIdle.has(sessionID)
        cancelIdle(sessionID)
        // A follow-up must not discard a successful reply that is still in its settle window.
        if (hadPendingReply) await speakLatest(sessionID, data)
        if (!automation) backgroundBySession.delete(sessionID)
        failedSessions.delete(sessionID)
        latestBySession.delete(sessionID)
        currentMessageBySession.delete(sessionID)
        const text = messageText(info)
        if (text) remember(prompts, sessionID, text)
      }
      return
    }
    if (type === "message.part.updated") {
      const part = data.part
      if (part?.type !== "text" || typeof part.text !== "string") return
      const role = roles.get(part.messageID)
      if (!role) return
      const partSessionID = sessionID || role.sessionID
      if (isAutomationMetadata(part.metadata) || isAutomationMetadata(part)) {
        remember(backgroundBySession, partSessionID, "automation")
        remember(prompts, partSessionID, part.text)
        return
      }
      if (failedSessions.has(partSessionID)) return
      const fullText = storePart(part.messageID, part)
      if (role.role === "user") {
        backgroundBySession.delete(partSessionID)
        remember(prompts, partSessionID, fullText)
        return
      }
      if (role.role !== "assistant" || failedMessages.has(part.messageID)) return
      if (!currentMessageBySession.has(partSessionID)) {
        remember(currentMessageBySession, partSessionID, part.messageID)
      }
      if (currentMessageBySession.get(partSessionID) !== part.messageID) return
      remember(latestBySession, partSessionID, {
        sessionID: partSessionID,
        messageID: part.messageID,
        text: fullText,
      })
      return
    }
    const idle = type === "session.idle" || (type === "session.status" && data.status?.type === "idle")
    if (!idle) return
    cancelIdle(sessionID)
    if (failedSessions.has(sessionID) || !latestBySession.get(sessionID)?.text?.trim()) return
    if (idleSettleMs === 0) {
      await speakLatest(sessionID, data)
      return
    }
    const timer = setTimeout(() => {
      pendingIdle.delete(sessionID)
      void speakLatest(sessionID, data).catch(() => {})
    }, idleSettleMs)
    pendingIdle.set(sessionID, timer)
  }

  return {
    event: handleEvent,
    dispose: async () => {
      disposed = true
      for (const timer of pendingIdle.values()) clearTimeout(timer)
      pendingIdle.clear()
      roots.clear()
      backgroundBySession.clear()
      prompts.clear()
      roles.clear()
      latestBySession.clear()
      currentMessageBySession.clear()
      partsByMessage.clear()
      failedMessages.clear()
      failedSessions.clear()
      await speak.drain?.()
    },
  }
}

async function setupOpenCode2(ctx) {
  const noop = () => {}
  if (typeof ctx?.event?.subscribe !== "function") return noop
  const controller = new AbortController()
  const speak = createSpeaker(ctx.options || {})
  const { handleEvent, handlePrompt } = createOpenCode2Handler(ctx, speak)
  let promptRegistration
  try {
    if (typeof ctx.session?.hook === "function") {
      promptRegistration = await ctx.session.hook("prompt", handlePrompt)
    }
  } catch (error) {
    console.warn(`[agent-voice] Could not observe OpenCode prompts: ${error?.message || String(error)}`)
  }
  const consuming = (async () => {
    for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
      if (controller.signal.aborted) break
      await handleEvent(event)
    }
  })().catch((error) => {
    if (!controller.signal.aborted) {
      console.warn(`[agent-voice] Event subscription failed: ${error?.message || String(error)}`)
    }
  })
  return async () => {
    controller.abort()
    try {
      await promptRegistration?.dispose?.()
    } finally {
      await consuming
      await speak.drain()
    }
  }
}

// OpenCode 1.18.29+ calls `server()`; OpenCode 2 reads `id` and `setup()`.
// No named exports: legacy V1 loaders treat every exported function as a plugin.
export default {
  id: "agent-voice",
  setup: setupOpenCode2,
  server: createOpenCode1Plugin,
}
