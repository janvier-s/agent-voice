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

function makeProvenance(id, sessionID, text, metadata, delivery = "steer", startsTurn = false) {
  return {
    id: id ?? null,
    sessionID,
    text: typeof text === "string" ? text : "",
    automation: isAutomationMetadata(metadata),
    delivery: delivery || "steer",
    startsTurn,
  }
}

let provenanceCounter = 0

function provenanceBatch(sessionID, records, current = null) {
  const ids = records.filter((record) => record.startsTurn).map((record) => record.id).filter(Boolean)
  if (!ids.length && current) {
    return { ...current, records: [...current.records, ...records].slice(-MAX_TRACKED) }
  }
  return {
    id: ids.length ? ids.join("+") : `${sessionID}:${++provenanceCounter}`,
    records,
  }
}

function provenanceText(provenance) {
  return (provenance?.records || []).map((record) => record.text).filter(Boolean).join("\n")
}

function provenanceAutomation(provenance) {
  return (provenance?.records || []).some((record) => record.automation)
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

async function replyPayload(ctx, data, latest, roots, provenance, v2) {
  const sessionID = latest.sessionID
  const record = await sessionRecord(ctx, sessionID, v2, roots)
  const backgroundReasons = []
  if (!record.root) backgroundReasons.push(record.info ? "child-session" : "unknown-session")
  if (provenanceAutomation(provenance)) backgroundReasons.push("automation")
  if (isAutomationMetadata(record.info?.metadata)) backgroundReasons.push("automation")
  return {
    last_assistant_message: latest.text,
    messageID: latest.messageID,
    sessionID,
    cwd: record.info?.location?.directory || data?.cwd || ctx?.location?.directory || ctx?.directory || "",
    lastUserInput: provenanceText(provenance),
    background: backgroundReasons.length > 0,
    backgroundReasons: [...new Set(backgroundReasons)],
    source: "opencode",
  }
}

function createOpenCode2Handler(ctx, speak) {
  const roots = new Map()
  const pendingByID = new Map()
  const deliveredBySession = new Map()
  const directSyntheticBySession = new Map()
  const currentBySession = new Map()
  const byAssistant = new Map()
  const messagesBySession = new Map()
  const messageOrderBySession = new Map()
  const currentMessageBySession = new Map()
  const partsByMessage = new Map()

  const storePending = (id, record) => {
    if (id) remember(pendingByID, id, record)
  }

  const ordinalOf = (data) => {
    const ordinal = Number(data?.ordinal)
    return Number.isFinite(ordinal) ? ordinal : 0
  }

  const partText = (messageID, ordinal) => partsByMessage.get(messageID)?.get(ordinal) ?? ""

  const recordMessage = (sessionID, messageID, text) => {
    let messages = messagesBySession.get(sessionID)
    if (!messages) {
      messages = new Map()
      remember(messagesBySession, sessionID, messages)
    }
    if (!messages.has(messageID)) {
      const order = messageOrderBySession.get(sessionID) || []
      order.push(messageID)
      remember(messageOrderBySession, sessionID, order.slice(-MAX_TRACKED))
    }
    const provenance = byAssistant.get(messageID) || currentBySession.get(sessionID) || provenanceBatch(sessionID, [])
    messages.set(messageID, { sessionID, messageID, text, provenance })
  }

  const clearMessages = (sessionID) => {
    for (const messageID of messageOrderBySession.get(sessionID) || []) {
      byAssistant.delete(messageID)
    }
    messagesBySession.delete(sessionID)
    messageOrderBySession.delete(sessionID)
    currentBySession.delete(sessionID)
  }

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
    recordMessage(sessionID, messageID, fullText)
  }

  const handlePrompt = (event) => {
    const sessionID = event?.sessionID
    const id = event?.messageID ?? event?.inboxID ?? event?.id
    storePending(id, makeProvenance(id, sessionID, event?.prompt?.text, event?.metadata, event?.delivery, true))
  }

  const handleEvent = async (input) => {
    const type = input?.type
    const data = inputData(input)
    const sessionID = sessionIDOf(data)
    if (type === "session.created") {
      rememberCreatedSession(data, roots)
      return
    }
    if (type === "session.inbox.enqueued") {
      const item = data?.item
      const id = data?.inboxID ?? item?.id
      storePending(id, makeProvenance(
        id,
        sessionID,
        item?.payload?.text,
        item?.payload?.metadata,
        item?.delivery,
        item?.type === "user" || isAutomationMetadata(item?.payload?.metadata)
      ))
      return
    }
    if (type === "session.synthetic") {
      // Direct synthetic events have no inboxID. Keep them only as a fallback
      // for builds that do not also emit the correlating inbox events.
      const record = makeProvenance(
        data?.messageID,
        sessionID,
        data?.text,
        data?.metadata,
        data?.delivery,
        isAutomationMetadata(data?.metadata)
      )
      const records = [...(directSyntheticBySession.get(sessionID) || []), record].slice(-MAX_TRACKED)
      remember(directSyntheticBySession, sessionID, records)
      return
    }
    if (type === "session.inbox.delivered") {
      const id = data?.inboxID
      const record = pendingByID.get(id) || makeProvenance(id, sessionID, "", null)
      pendingByID.delete(id)
      const records = [...(deliveredBySession.get(sessionID) || []), record].slice(-MAX_TRACKED)
      remember(deliveredBySession, sessionID, records)
      return
    }
    if (type === "session.inbox.delivery.changed") {
      const id = data?.inboxID
      const record = pendingByID.get(id)
      if (record) remember(pendingByID, id, { ...record, delivery: data?.delivery })
      return
    }
    if (type === "session.inbox.cancelled") {
      const id = data?.inboxID
      pendingByID.delete(id)
      const records = (deliveredBySession.get(sessionID) || []).filter((record) => record.id !== id)
      if (records.length) remember(deliveredBySession, sessionID, records)
      else deliveredBySession.delete(sessionID)
      return
    }
    if (type === "session.step.started") {
      const messageID = data?.assistantMessageID
      const delivered = deliveredBySession.get(sessionID) || []
      const direct = directSyntheticBySession.get(sessionID) || []
      let batch
      if (delivered.length || direct.length) {
        const records = [...delivered, ...direct].slice(-MAX_TRACKED)
        batch = provenanceBatch(sessionID, records, currentBySession.get(sessionID) || null)
        remember(currentBySession, sessionID, batch)
        deliveredBySession.delete(sessionID)
        directSyntheticBySession.delete(sessionID)
      } else {
        // Tool-driven continuation of the current input batch.
        batch = currentBySession.get(sessionID) || provenanceBatch(sessionID, [])
      }
      remember(byAssistant, messageID, batch)
      return
    }
    if (type === "session.execution.started") {
      clearMessages(sessionID)
      currentMessageBySession.delete(sessionID)
      return
    }
    if (type === "session.execution.failed" || type === "session.execution.interrupted") {
      clearMessages(sessionID)
      currentMessageBySession.delete(sessionID)
      // Inputs consumed by a failed run must not leak provenance into a later
      // genuine turn. Pending inbox items remain until they are delivered or
      // cancelled.
      deliveredBySession.delete(sessionID)
      directSyntheticBySession.delete(sessionID)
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
    const order = messageOrderBySession.get(sessionID) || []
    const messages = messagesBySession.get(sessionID) || new Map()
    const selected = new Map()
    for (const messageID of order) {
      const message = messages.get(messageID)
      if (message?.text?.trim()) selected.set(message.provenance.id, message)
    }
    try {
      // One final reply per input batch. Intermediate status messages in the
      // same batch are replaced by that batch's final assistant message.
      for (const message of selected.values()) {
        const payload = await replyPayload(ctx, data, message, roots, message.provenance, true)
        await speak(payload)
      }
    } finally {
      clearMessages(sessionID)
      currentMessageBySession.delete(sessionID)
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
  const currentBySession = new Map()
  const byAssistant = new Map()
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
      currentBySession.delete(sessionID)
      return
    }
    const provenance = byAssistant.get(latest.messageID) || currentBySession.get(sessionID) || { records: [] }
    try {
      const payload = await replyPayload(ctx, data, latest, roots, provenance, false)
      await speak(payload)
    } finally {
      byAssistant.delete(latest.messageID)
      currentBySession.delete(sessionID)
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
      currentBySession.delete(sessionID)
      remember(failedSessions, sessionID, true)
      cancelIdle(sessionID)
      latestBySession.delete(sessionID)
      currentMessageBySession.delete(sessionID)
      return
    }
    if (type === "message.updated") {
      const info = data.info ?? {}
      const role = info.role ?? (info.type === "synthetic" ? "user" : undefined)
      if (info.id && role) remember(roles, info.id, { role, sessionID })
      if (role === "assistant" && info.id) {
        // Snapshot now: later user or automation messages cannot rewrite this
        // assistant message's provenance.
        remember(byAssistant, info.id, {
          sessionID,
          records: currentBySession.get(sessionID) || [],
        })
        remember(currentMessageBySession, sessionID, info.id)
        if (info.error) {
          cancelIdle(sessionID)
          remember(failedMessages, info.id, true)
          latestBySession.delete(sessionID)
        } else {
          failedMessages.delete(info.id)
        }
      }
      if (role === "user") {
        const hadPendingReply = pendingIdle.has(sessionID)
        cancelIdle(sessionID)
        // A follow-up must not discard a successful reply that is still in its settle window.
        if (hadPendingReply) await speakLatest(sessionID, data)
        failedSessions.delete(sessionID)
        latestBySession.delete(sessionID)
        currentMessageBySession.delete(sessionID)
        const record = makeProvenance(
          info.id,
          sessionID,
          messageText(info),
          info.metadata,
          info.delivery ?? data?.delivery,
          true
        )
        remember(currentBySession, sessionID, [record])
      }
      return
    }
    if (type === "message.part.updated") {
      const part = data.part
      if (part?.type !== "text" || typeof part.text !== "string") return
      const role = roles.get(part.messageID)
      if (!role) return
      const partSessionID = sessionID || role.sessionID
      if (failedSessions.has(partSessionID)) return
      const fullText = storePart(part.messageID, part)
      if (role.role === "user") {
        const records = [...(currentBySession.get(partSessionID) || [])]
        const index = records.findIndex((record) => record.id === part.messageID)
        const existing = index >= 0 ? records[index] : undefined
        const record = makeProvenance(
          part.messageID,
          partSessionID,
          fullText,
          part.metadata,
          part.delivery ?? data?.delivery ?? existing?.delivery,
        )
        record.automation = Boolean(
          existing?.automation || isAutomationMetadata(part.metadata) || isAutomationMetadata(part)
        )
        if (index >= 0) records[index] = record
        else records.push(record)
        remember(currentBySession, partSessionID, records)
        return
      }
      if (role.role !== "assistant" || failedMessages.has(part.messageID)) return
      if (!byAssistant.has(part.messageID)) {
        remember(byAssistant, part.messageID, {
          sessionID: partSessionID,
          records: currentBySession.get(partSessionID) || [],
        })
      }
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
      currentBySession.clear()
      byAssistant.clear()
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
