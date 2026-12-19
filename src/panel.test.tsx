import { assert, mockHost, mount, stored, test } from 'orca/testing'
import * as panel from './panel'
import type { HistoryEntry } from './protocol'

const settings = {
  enabled: true,
  voice: 'piper:en_US-lessac-medium',
  rate: '+25%',
  volume: 100,
  muteBackground: true,
  opencodeIntegration: false,
  focusedWorkspaceOnly: false
}

test('shows the worker-published activity and follows its updates', async () => {
  const host = mockHost({
    settings,
    storage: {
      voiceActivity: {
        playback: { phase: 'playing', sentence: 3, sentences: 12, preview: 'Hello.' },
        setup: { phase: 'idle' },
        requested: null,
        preparingVoice: null
      }
    },
    requests: { 'voice.history': { entries: [] } }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Progress' }), JSON.stringify(view.persisted.storage))
})

test('a pressed Read turns into a spinner, and labels show the workspace', async () => {
  const host = mockHost({
    settings,
    storage: { voiceHistory: { entries: [{ id: 'a', role: 'assistant', text: 'Posted.', workspace: 'Work' }] } },
    requests: {
      'voice.speakEntry': { ok: true, message: 'Reading the selected message aloud.' }
    }
  })
  const view = await mount(panel, { host })
  await view.select({ type: 'Tabs', label: 'Pages' }, 'History')
  assert.ok(view.find({ text: 'Work' }))
  assert.equal(view.find({ type: 'Spinner' }), null)
  await view.press({ type: 'IconButton', label: 'Read message' })

  assert.ok(view.find({ type: 'Spinner', label: 'Preparing' }))
  assert.equal((view.persisted.storage.voiceActivity as { requested: unknown }).requested !== null, true)
})

const activity = (over: Record<string, unknown> = {}) => ({
  playback: { phase: 'idle' },
  setup: { phase: 'idle' },
  requested: null,
  preparingVoice: null,
  platform: 'darwin',
  ...over
})

const entries: HistoryEntry[] = [
  { id: 'a', role: 'assistant', text: 'Posting of Vol. 2 pages is complete.', workspace: 'Work' },
  { id: 'b', role: 'user', text: 'Ship it.', workspace: 'Scratch' },
  { id: 'c', role: 'assistant', text: '1.13.0 is installed.', workspace: 'Scratch' }
]

function hostWith(over: Record<string, unknown> = {}, requests: Record<string, unknown> = {}) {
  return mockHost({
    settings,
    storage: { voiceActivity: activity(over), voiceHistory: { entries } },
    requests: {
      'voice.pause': { ok: true, message: 'Paused.' },
      'voice.resume': { ok: true, message: 'Resumed.' },
      ...requests
    }
  })
}


test('player shows the latest saved reply with separate history and settings pages', async () => {
  const view = await mount(panel, { host: hostWith() })
  assert.ok(view.find({ text: 'Latest saved reply' }))
  assert.ok(view.find({ text: /Posting of Vol. 2/ }))
  assert.equal(view.find({ label: 'Workspace' }), null)
  assert.equal(view.find({ type: 'Slider', label: 'Volume' }), null)
  await view.select({ type: 'Tabs', label: 'Pages' }, 'History')
  assert.ok(view.find({ label: 'Workspace' }))
  assert.equal(view.find({ text: 'Read again' }), null)
  await view.select({ type: 'Tabs', label: 'Pages' }, 'Settings')
  assert.equal(view.find({ type: 'Slider', label: 'Volume' }), null)
  assert.ok(view.find({ type: 'Select', label: 'Engine' }))
  assert.equal(view.find({ type: 'Button', text: 'Browse' }), null)
  assert.equal(view.find({ label: 'Workspace' }), null)
  assert.equal(JSON.stringify(view.tree()).includes('\u2014'), false)
})

test('the primary-selection note only shows on Linux', async () => {
  const mac = await mount(panel, { host: hostWith() })
  assert.equal(mac.find({ text: /without copying/ }), null)
  const linux = await mount(panel, { host: hostWith({ platform: 'linux' }) })
  assert.ok(linux.find({ text: /without copying/ }))
})

test('history filters by speaker and workspace', async () => {
  const view = await mount(panel, { host: hostWith() })
  await view.select({ type: 'Tabs', label: 'Pages' }, 'History')
  await view.select({ label: 'Who' }, 'user')
  assert.equal(view.find({ text: /Posting of Vol. 2/ }), null)
  assert.ok(view.find({ text: /Ship it/ }))
  await view.select({ label: 'Who' }, 'all')
  await view.select({ label: 'Workspace' }, 'Work')
  assert.ok(view.find({ text: /Posting of Vol. 2/ }))
  assert.equal(view.find({ text: /1\.13\.0 is installed/ }), null)
  await view.select({ label: 'Who' }, 'user')
  assert.ok(view.find({ text: 'No messages match these filters.' }))
})

test('the entry being read shows Pause, then Resume while paused', async () => {
  const playing = await mount(panel, { host: hostWith({ playback: { phase: 'playing', entry: 'a', sentence: 1 } }) })
  await playing.select({ type: 'Tabs', label: 'Pages' }, 'History')
  assert.ok(playing.find({ type: 'IconButton', label: 'Pause message' }))
  await playing.press({ type: 'IconButton', label: 'Pause message' })
  assert.equal(playing.host.callsOf('plugin.request').some((c) => JSON.stringify(c).includes('voice.pause')), true)
  const paused = await mount(panel, { host: hostWith({ playback: { phase: 'playing', entry: 'a', paused: true } }) })
  await paused.select({ type: 'Tabs', label: 'Pages' }, 'History')
  assert.ok(paused.find({ type: 'IconButton', label: 'Resume message' }))
  assert.equal(paused.find({ type: 'IconButton', label: 'Pause message' }), null)
})

test('the progress bar toggles Pause and Resume next to Stop', async () => {
  const playing = await mount(panel, { host: hostWith({ playback: { phase: 'playing', sentence: 2, sentences: 5 } }) })
  assert.ok(playing.find({ type: 'Button', text: '❚❚' }))
  assert.ok(playing.find({ type: 'IconButton', label: 'Stop' }))
  await playing.press({ type: 'Button', text: '❚❚' })
  assert.ok(JSON.stringify(playing.host.callsOf('plugin.request')).includes('voice.pause'))
  const paused = await mount(panel, { host: hostWith({ playback: { phase: 'playing', paused: true, sentence: 2 } }) })
  assert.ok(paused.find({ type: 'Button', text: '▶︎' }))
  assert.ok(paused.find({ type: 'Progress', label: /^Paused/ }))
  const estimated = await mount(panel, {
    host: hostWith({ playback: { phase: 'playing', sentence: 2, sentences: 9, estimated: true } })
  })
  assert.ok(estimated.find({ type: 'Progress', label: 'Speaking sentence 2 of about 9' }))
})

test('playback speed remains available on every page', async () => {
  const view = await mount(panel, { host: hostWith() })
  for (const text of ['Player', 'History', 'Settings']) {
    await view.select({ type: 'Tabs', label: 'Pages' }, text)
    assert.ok(view.find({ type: 'IconButton', label: 'Speed' }))
    assert.ok(view.find({ type: 'IconButton', label: 'Volume' }))
    assert.ok(view.find({ type: 'IconButton', label: 'Voice' }))
  }
})

test('history follows the worker without a refresh, and the voice note names the engine', async () => {
  const view = await mount(panel, { host: hostWith() })
  await view.select({ type: 'Tabs', label: 'Pages' }, 'History')
  assert.ok(view.find({ text: /Posting of Vol. 2/ }))
  const edge = await mount(panel, {
    host: mockHost({ settings: { ...settings, voice: 'en-US-AndrewMultilingualNeural' }, storage: { voiceActivity: activity() } }),
    persisted: { plugin: { view: { voiceOpen: true, optionsOpen: false, who: 'all', workspace: 'all' } } }
  })
  await edge.select({ type: 'Tabs', label: 'Pages' }, 'Settings')
  assert.ok(edge.find({ text: /Microsoft's free online service/ }))
  assert.ok(JSON.stringify(edge.tree()).includes('Andrew · English (US)'))
  // The notice can be closed, and comes back for a different Edge voice.
  await edge.press({ type: 'IconButton', label: 'Hide this notice' })
  assert.equal(edge.find({ text: /Microsoft's free online service/ }), null)
  await edge.select({ type: 'Select', label: 'Voice' }, 'en-US-AvaMultilingualNeural')
  assert.ok(edge.find({ text: /Microsoft's free online service/ }))
  await edge.press({ type: 'IconButton', label: 'Hide this notice' })
  await edge.select({ type: 'Select', label: 'Voice' }, 'en-US-AndrewMultilingualNeural')
  assert.ok(edge.find({ text: /Microsoft's free online service/ }))
  // Local voices get no notice.
  const local = await mount(panel, {
    host: hostWith(),
    persisted: { plugin: { view: { voiceOpen: true, optionsOpen: false, who: 'all', workspace: 'all' } } }
  })
  assert.equal(local.find({ text: /Microsoft's free online service/ }), null)
})

test('section titles share one style and there are no divider lines', async () => {
  const view = await mount(panel, { host: hostWith() })
  for (const title of ['Read selected text', 'Read again']) {
    const node = view.find({ type: 'Text', text: title })
    assert.ok(node, title)
  }
  assert.equal(view.findAll({ type: 'Separator' }).length, 0)
  assert.deepEqual(view.findAll({ type: 'Heading' }).map((h) => h.text).filter((t) => t !== '+' && t !== '−'), ['AgentVoice'])
})

test('emoji flags are an option, off by default', async () => {
  const persisted = (flags: boolean) => ({ plugin: { view: stored({ voiceOpen: true, optionsOpen: true, who: 'all', workspace: 'all', flags, edgeVoices: true }, 2) } })
  const plain = await mount(panel, { host: hostWith(), persisted: persisted(false) })
  await plain.select({ type: 'Tabs', label: 'Pages' }, 'Settings')
  assert.equal(JSON.stringify(plain.tree()).includes('🇺🇸'), false)
  assert.ok(JSON.stringify(plain.tree()).includes('English (US)'))
  await plain.toggle({ type: 'Switch', label: 'Flags in the language list' })
  assert.ok(JSON.stringify(plain.tree()).includes('🇺🇸  English (US)'))
})

test('Edge voices are off by default; turning them off moves an Edge voice to Piper', async () => {
  const persisted = { plugin: { view: { voiceOpen: true, optionsOpen: false, who: 'all', workspace: 'all' } } }
  const view = await mount(panel, { host: hostWith(), persisted })
  let tree = JSON.stringify(view.tree())
  assert.equal(tree.includes('• Edge'), false)
  assert.equal(tree.includes('Multilingual'), false)
  await view.select({ type: 'Tabs', label: 'Pages' }, 'Settings')
  await view.select({ type: 'Select', label: 'Engine' }, 'edge')
  tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('Andrew • Edge'))
  assert.ok(tree.includes('Multilingual • Edge'))

  const host = mockHost({ settings: { ...settings, voice: 'en-US-AvaMultilingualNeural' }, storage: { voiceActivity: activity() } })
  const edgeView = await mount(panel, { host, persisted })
  await edgeView.select({ type: 'Tabs', label: 'Pages' }, 'Settings')
  await edgeView.select({ type: 'Select', label: 'Engine' }, 'piper')
  for (let i = 0; i < 20 && host.data().settings.voice !== 'piper:en_US-hfc_male-medium'; i++) await new Promise((r) => setTimeout(r, 10))
  assert.equal(host.data().settings.voice, 'piper:en_US-hfc_male-medium')
  assert.equal(JSON.stringify(edgeView.tree()).includes('• Edge'), false)
})

test('an older saved panel view starts with Edge voices off', async () => {
  const view = await mount(panel, {
    host: hostWith(),
    persisted: { plugin: { view: stored({ voiceOpen: true, optionsOpen: false, who: 'all', workspace: 'all', edgeVoices: true }, 1) } }
  })
  assert.equal(JSON.stringify(view.tree()).includes('• Edge'), false)
})

test('Voice and Options fold on the Settings page', async () => {
  const view = await mount(panel, { host: hostWith() })
  await view.select({ type: 'Tabs', label: 'Pages' }, 'Settings')
  const header = (title: string) => view.findAll({ type: 'ListItem' }).find((e) => e.text.startsWith(title))!
  assert.ok(view.find({ type: 'List', label: 'Voice' }))
  assert.ok(view.find({ type: 'List', label: 'Options' }))
  for (const title of ['Options']) assert.ok(header(title).text.endsWith('+'))
  assert.ok(header('Voice').text.endsWith('−'))
  assert.equal(header('Voice').text.includes('Lessac'), false)
  await view.press(header('Voice'))
  assert.ok(header('Voice').text.includes('Lessac'))
  assert.equal(view.find({ text: /Posting of Vol. 2/ }), null)
  assert.equal(view.find({ label: 'Who' }), null)
  await view.select({ type: 'Tabs', label: 'Pages' }, 'History')
  assert.ok(view.find({ text: /Posting of Vol. 2/ }))
})

test('a failed read shows one error and clears pending playback', async () => {
  const host = hostWith({}, { 'voice.speakSelection': { ok: false, message: 'Copy some text first.' } })
  const view = await mount(panel, { host })
  await view.press(view.findAll({ type: 'Button', text: 'Read' })[0])
  assert.equal(view.findAll({ type: 'Text', text: 'Copy some text first.' }).length, 1)
  assert.equal(view.find({ type: 'Spinner' }), null)
})

test('setup errors stay visible once when Voice is folded or open', async () => {
  const host = hostWith({ setup: { phase: 'error', voice: settings.voice, message: 'Download failed.' } })
  const view = await mount(panel, { host })
  assert.equal(view.findAll({ type: 'Text', text: 'Download failed.' }).length, 1)
  await view.select({ type: 'Tabs', label: 'Pages' }, 'Settings')
  await view.press(view.findAll({ type: 'ListItem' }).find(item => item.text.startsWith('Voice'))!)
  assert.equal(view.findAll({ type: 'Text', text: 'Download failed.' }).length, 1)
})

test('folded Voice identifies online voices', async () => {
  const host = mockHost({ settings: { ...settings, voice: 'en-US-AndrewMultilingualNeural' } })
  const view = await mount(panel, { host })
  await view.select({ type: 'Tabs', label: 'Pages' }, 'Settings')
  await view.press(view.findAll({ type: 'ListItem' }).find(item => item.text.startsWith('Voice'))!)
  assert.ok(view.find({ type: 'Text', text: 'Andrew • Edge' }))
})

test('Speed keeps the saved rate until a preset is selected', async () => {
  const host = hostWith()
  const view = await mount(panel, { host })
  await view.press({ type: 'IconButton', label: 'Speed' })
  assert.ok(JSON.stringify(view.tree()).includes('1.25x'))
  for (const rate of ['+0%', '+32%', '+64%']) {
    await view.select({ type: 'Select', label: 'Speed' }, rate)
    assert.equal(host.data().settings.rate, rate)
  }
  const tree = JSON.stringify(view.tree())
  for (const label of ['0.75x', '1x', '1.32x', '1.5x', '1.64x', '2x']) assert.ok(tree.includes(label))
  assert.equal(tree.includes('1.25x'), false)
  assert.equal(tree.includes('2.53x'), false)
})

test('header, favourites and sentence transport work during playback', async () => {
  const host = hostWith({ playback: { phase: 'playing', sentence: 2, sentences: 3 } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Badge', text: 'ON' }))
  await view.press({ type: 'ListItem', text: /Auto-read/ })
  assert.equal(host.data().settings.enabled, false)
  assert.ok(view.find({ type: 'Badge', text: 'OFF' }))
  await view.press({ type: 'ListItem', text: /Auto-read/ })
  assert.equal(host.data().settings.enabled, true)
  assert.ok(view.find({ type: 'Badge', text: 'ON' }))
  await view.select({ type: 'Tabs', label: 'Pages' }, 'Settings')
  await view.press({ type: 'IconButton', label: 'Add favourite' })
  assert.ok(view.find({ type: 'Button', text: /Lessac/ }))
  await view.press({ type: 'IconButton', label: 'Next sentence' })
  assert.ok(JSON.stringify(host.callsOf('plugin.request')).includes('voice.next'))
})

test('clicking a sentence seeks within the current playback', async () => {
  const host = hostWith({
    playback: { phase: 'playing', pid: 73, sentence: 1, lines: ['First.', 'Second.'] }
  }, { 'voice.seek': { ok: true } })
  const view = await mount(panel, { host })
  await view.press({ type: 'ListItem', text: 'Second.' })
  const calls = JSON.stringify(host.callsOf('plugin.request'))
  assert.ok(calls.includes('voice.seek') && calls.includes('"pid":73') && calls.includes('"sentence":2'))
})

test('engine selection isolates Kokoro and installed system voices from Edge', async () => {
  const host = hostWith({ extraVoices: [
    { engine: 'kokoro', id: 'kokoro:af_heart', label: 'Heart', lang: 'en-US' },
    { engine: 'system', id: 'system:Samantha', label: 'Samantha', lang: 'en-US' }
  ] })
  const view = await mount(panel, { host })
  await view.select({ type: 'Tabs', label: 'Pages' }, 'Settings')
  await view.select({ type: 'Select', label: 'Engine' }, 'kokoro')
  assert.equal(host.data().settings.voice, 'kokoro:af_heart')
  assert.ok(JSON.stringify(view.tree()).includes('Heart'))
  assert.equal(JSON.stringify(view.tree()).includes('Andrew • Edge'), false)
  await view.select({ type: 'Select', label: 'Engine' }, 'system')
  assert.equal(host.data().settings.voice, 'system:Samantha')
  assert.equal(view.find({ text: /Microsoft's free online service/ }), null)
})

test('uninstall preparation requires explicit confirmation and reports the result', async () => {
  const host = hostWith({}, { 'voice.prepareUninstall': { ok: true, message: 'Integration removed.' } })
  const view = await mount(panel, { host })
  await view.select({ type: 'Tabs', label: 'Pages' }, 'Settings')
  await view.press(view.findAll({ type: 'ListItem' }).find(item => item.text.startsWith('Options'))!)
  const open = () => view.press({ type: 'Button', text: 'Clean up before uninstall' })
  await open()
  await view.press({ type: 'Button', text: 'Cancel' })
  assert.equal(host.callsOf('plugin.request').length, 0)
  await open()
  await view.press({ type: 'Button', text: 'Clean up' })
  assert.equal(host.callsOf('plugin.request').length, 1)
  assert.ok(view.find({ text: 'Integration removed.' }))
})

test('Kokoro setup names the right engine', async () => {
  const view = await mount(panel, { host: hostWith({ setup: { phase: 'installing', voice: 'kokoro:af_heart' } }) })
  assert.ok(view.find({ type: 'Spinner', label: 'Installing Kokoro…' }))
})

test('player shows the whole transcript with a quiet sentence cue and real word timing only', async () => {
  const lines = Array.from({ length: 10 }, (_, i) => 'Line ' + i)
  const timed = await mount(panel, { host: hostWith({ playback: { phase: 'playing', pid: 82, sentence: 2, lines: ['One two three', 'Four five six'], wordIndex: 1 } }) })
  assert.ok(timed.find({ type: 'Text', text: 'five' }))
  const plain = await mount(panel, { host: hostWith({ playback: { phase: 'playing', pid: 82, sentence: 8, lines } }) })
  assert.ok(plain.find({ type: 'Text', text: 'Line 0' }))
  assert.ok(plain.find({ type: 'Text', text: 'Line 9' }))
  assert.equal(plain.find({ type: 'Button', text: 'Full transcript' }), null)
  assert.equal(plain.find({ type: 'Button', text: 'Voice settings' }), null)
})

test('the cross button reads a verse and the links switch saves', async () => {
  const host = hostWith({}, { 'voice.speakText': { ok: true, message: 'Reading.' } })
  const view = await mount(panel, { host })
  await view.select({ type: 'Tabs', label: 'Pages' }, 'Settings')
  await view.press(view.findAll({ type: 'ListItem' }).find((e) => e.text.startsWith('Options'))!)
  await view.press({ type: 'Button', text: '✝' })
  assert.ok(JSON.stringify(host.callsOf('plugin.request')).includes('voice.speakText'))
  assert.ok(view.find({ type: 'Switch', label: 'Read links and IDs' }))
})

test('the transport bar opens speed, volume and voice controls', async () => {
  const host = hostWith()
  const view = await mount(panel, { host })
  await view.press({ type: 'IconButton', label: 'Volume' })
  assert.ok(view.find({ type: 'Slider', label: 'Volume' }))
  await view.press({ type: 'IconButton', label: 'Voice' })
  assert.ok(view.find({ type: 'Select', label: 'Voice' }))
  assert.equal(view.find({ type: 'Slider', label: 'Volume' }), null)
})

test('Read again stays visible while the transcript fills the saved reply spot', async () => {
  const view = await mount(panel, { host: hostWith({ playback: { phase: 'playing', pid: 5, sentence: 1, lines: ['Hello there.'] } }) })
  assert.ok(view.find({ text: 'Read again' }))
  assert.ok(view.find({ type: 'Text', text: 'Hello there.' }))
  assert.equal(view.find({ text: 'Latest saved reply' }), null)
})
