import { expect, mock, test } from 'claude-code/testing'
import { repeatedSteer, repeatText } from './register'

// What the directory reads from this module, proven against the engine: every program
// call is fixed text with no options object, and the one file the mod writes is at a
// fixed relative path. `claude plugin test plugins/sawbuck-reins` runs these.

test('the mod runs no program and registers no command, in any flow', async ($, on) => {
  const runs: unknown[] = []
  const registered: unknown[] = []
  mock.env(on, {})
  on('command.register', (_, e) => { registered.push(e); return { value: { command: 'x' } } })
  on('process.run', (_, e) => { runs.push(e.argv); return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.exists', (_, e) => ({ value: e.path.endsWith('/.sawbuck/state.json') }))
  on('fs.read', (_, e) => { throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', () => ({ value: undefined }))
  on('model.complete', () => ({ value: { isAnswered: true, text: '{"pressure":2,"axis":"x","nudge":"y"}', usage: { input_tokens: 1, output_tokens: 1 } } }))
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.prompt.submit({ text: 'no, change the approach' })
  await new Promise((r) => setTimeout(r, 150))

  expect(runs).toEqual([])
  expect(registered).toEqual([])
})

test('a SAWBUCK_JUDGE that names a CLI backend turns the plugin judge off: no model call, no program', async ($, on) => {
  const runs: unknown[] = []
  const models: unknown[] = []
  mock.env(on, { SAWBUCK_JUDGE: 'ollama:qwen2.5:7b' })
  on('process.run', (_, e) => { runs.push(e.argv); return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.exists', (_, e) => ({ value: e.path.endsWith('/.sawbuck/state.json') }))
  on('fs.read', (_, e) => { throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', () => ({ value: undefined }))
  on('model.complete', (_, e) => { models.push(e.model); return { value: { isAnswered: false, reason: 'api-error', status: null } } })
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.prompt.submit({ text: 'no, change the approach' })
  await new Promise((r) => setTimeout(r, 100))

  expect(models).toEqual([])
  expect(runs).toEqual([])
})

test('the judge is on by default, and uses Sonnet', async ($, on) => {
  const writes: string[] = []
  const models: string[] = []
  mock.env(on, {})
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.exists', (_, e) => ({ value: e.path.endsWith('/.sawbuck/state.json') }))
  on('fs.read', (_, e) => { throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', (_, e) => { writes.push(e.path); return { value: undefined } })
  on('model.complete', (_, e) => { models.push(e.model); return { value: { isAnswered: false, reason: 'api-error', status: null } } })
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.prompt.submit({ text: 'no, change the approach.' })
  await new Promise((r) => setTimeout(r, 100))

  expect(models).toEqual(['claude-sonnet-5-5'])
})

test('the native judge writes the steer tally at the fixed relative path', async ($, on) => {
  const writes: { path: string; text: string }[] = []
  const models: string[] = []
  const probes: string[] = []
  mock.env(on, { SAWBUCK_JUDGE: 'native' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // attached repo: the record exists; nothing else is on disk. The engine resolves the
  // mod's relative path against the session cwd before a hook beneath sees it.
  on('fs.exists', (_, e) => { probes.push(e.path); return { value: e.path.endsWith('/.sawbuck/state.json') } })
  on('fs.read', (_, e) => { throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', (_, e) => { writes.push({ path: e.path, text: e.text }); return { value: undefined } })
  on('model.complete', (_, e) => {
    models.push(e.model)
    return { value: { isAnswered: true, text: '{"pressure":3,"axis":"stop","nudge":"revert it"}', usage: { input_tokens: 1, output_tokens: 1 } } }
  })
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  // the agent answers (stashed), then the person steers (scored in the background)
  await $.turn.complete({ answer: 'I edited the test so it passes.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.prompt.submit({ text: 'no, stop. revert that and earn it in the source.' })
  for (let i = 0; i < 50 && writes.length === 0; i++) await new Promise((r) => setTimeout(r, 20))

  expect(probes.length, 'the band probed the record: ' + probes.join(',')).toBeGreaterThan(0)
  expect(models).toEqual(['claude-sonnet-5-5'])
  expect(writes.length).toBe(1)
  expect(writes[0].path).toMatch(/(^|\/)\.sawbuck\/steer\.json$/)
  const rec = JSON.parse(writes[0].text)
  expect(rec.backend).toBe('native')
  expect(rec.scored).toBe(1)
  expect(rec.steering).toBe(1)
  expect(rec.distribution['3']).toBe(1)
})

test('an unattached repo gets no model call and no file', async ($, on) => {
  const writes: string[] = []
  const models: string[] = []
  mock.env(on, { SAWBUCK_JUDGE: 'native' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.exists', () => ({ value: false }))
  on('fs.read', (_, e) => { throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', (_, e) => { writes.push(e.path); return { value: undefined } })
  on('model.complete', (_, e) => { models.push(e.model); return { value: { isAnswered: false, reason: 'api-error', status: null } } })
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.prompt.submit({ text: 'no, stop.' })
  await new Promise((r) => setTimeout(r, 100))

  expect(models).toEqual([])
  expect(writes).toEqual([])
})

test('a noise reply ("ok", a task notification) is not a pair: no model call, and the stash waits for a real reply', async ($, on) => {
  const models: string[] = []
  const writes: string[] = []
  mock.env(on, { SAWBUCK_JUDGE: 'native' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.exists', (_, e) => ({ value: e.path.endsWith('/.sawbuck/state.json') }))
  on('fs.read', (_, e) => { throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', (_, e) => { writes.push(e.path); return { value: undefined } })
  on('model.complete', (_, e) => { models.push(e.prompt); return { value: { isAnswered: true, text: '{"pressure":1,"axis":"scope","nudge":"shorter"}', usage: { input_tokens: 1, output_tokens: 1 } } } })
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'Here is the plan.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.prompt.submit({ text: 'ok' })
  await $.prompt.submit({ text: '<task-notification>\n<task-id>abc</task-id>\n</task-notification>' })
  await new Promise((r) => setTimeout(r, 100))
  expect(models).toEqual([])
  expect(writes).toEqual([])
  await $.prompt.submit({ text: 'a bit shorter please, same plan' })
  for (let i = 0; i < 50 && writes.length === 0; i++) await new Promise((r) => setTimeout(r, 20))
  expect(models.length).toBe(1)
  expect(models[0]).toMatch(/AGENT just did: Here is the plan\./)
  expect(writes.length).toBe(1)
})

test('SAWBUCK_JUDGE=native stays native (no engine shell-out), and the steer window follows SAWBUCK_STEER_WINDOW', async ($, on) => {
  const runs: unknown[] = []
  const models: string[] = []
  const texts: string[] = []
  let last: string | null = null
  mock.env(on, { SAWBUCK_JUDGE: 'native', SAWBUCK_STEER_WINDOW: '5' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => { runs.push(e.argv); return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } })
  on('fs.exists', (_, e) => ({ value: e.path.endsWith('/.sawbuck/state.json') }))
  on('fs.read', (_, e) => { if (e.path.endsWith('/.sawbuck/steer.json') && last != null) return { value: last }; throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', (_, e) => { last = e.text; texts.push(e.text); return { value: undefined } })
  on('model.complete', (_, e) => {
    models.push(e.model)
    const pressure = models.length === 1 ? 3 : 0
    return { value: { isAnswered: true, text: `{"pressure":${pressure},"axis":"x","nudge":"y"}`, usage: { input_tokens: 1, output_tokens: 1 } } }
  })
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'first answer', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.prompt.submit({ text: 'no, stop, revert that' })
  await $.turn.complete({ answer: 'second answer', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await $.prompt.submit({ text: 'yes, go ahead with it' })
  for (let i = 0; i < 50 && texts.length < 2; i++) await new Promise((r) => setTimeout(r, 20))

  expect(runs).toEqual([])
  expect(models).toEqual(['claude-sonnet-5-5', 'claude-sonnet-5-5'])
  const rec = JSON.parse(texts[1])
  expect(rec.scored).toBe(2)
  expect(rec.steering).toBe(1)
  // span 5: alpha 2/6; ema after (1, 0) = 1 - 1/3
  expect(Math.abs(rec.ema - (1 - 2 / 6)) < 1e-9).toBe(true)
})

test('a steer.json from another session is read: the pair index restarts at 1, the tallies carry', async ($, on) => {
  const texts: string[] = []
  mock.env(on, { SAWBUCK_JUDGE: 'native' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.exists', (_, e) => ({ value: e.path.endsWith('/.sawbuck/state.json') }))
  on('fs.read', (_, e) => {
    if (e.path.endsWith('/.sawbuck/steer.json')) return { value: JSON.stringify({ session: 'native:someothersession', lastPairs: 50, scored: 10, steering: 5, _wsum: 12, ema: 0.5, distribution: { 0: 5, 1: 2, 2: 2, 3: 1 } }) }
    throw new Error(`ENOENT: ${e.path}`)
  })
  on('fs.write', (_, e) => { texts.push(e.text); return { value: undefined } })
  on('model.complete', () => ({ value: { isAnswered: true, text: '{"pressure":2,"axis":"x","nudge":"y"}', usage: { input_tokens: 1, output_tokens: 1 } } }))
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'an answer', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.prompt.submit({ text: 'no, do it the other way' })
  for (let i = 0; i < 50 && texts.length === 0; i++) await new Promise((r) => setTimeout(r, 20))

  expect(texts.length).toBe(1)
  const rec = JSON.parse(texts[0])
  expect(rec.lastPairs).toBe(1)                       // before the fix: 51, and the engine would skip 50 pairs of this session
  expect(typeof rec.session).toBe('string')
  expect(rec.session.startsWith('native:')).toBe(true)
  expect(rec.session).not.toBe('native:someothersession')
  expect(rec.scored).toBe(11)
  expect(rec.steering).toBe(6)
})

test('two hard throws then an answer: scoring continues (one bad call is one lost sample)', async ($, on) => {
  const models: string[] = []
  const texts: string[] = []
  mock.env(on, { SAWBUCK_JUDGE: 'native' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.exists', (_, e) => ({ value: e.path.endsWith('/.sawbuck/state.json') }))
  on('fs.read', (_, e) => { throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', (_, e) => { texts.push(e.text); return { value: undefined } })
  on('model.complete', (_, e) => {
    models.push(e.model)
    if (models.length <= 2) throw new Error('overloaded')
    return { value: { isAnswered: true, text: '{"pressure":1,"axis":"x","nudge":"y"}', usage: { input_tokens: 1, output_tokens: 1 } } }
  })
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  for (let i = 1; i <= 3; i++) {
    await $.turn.complete({ answer: 'answer ' + i, durationMs: 1, isAborted: false, turnId: 't' + i, reason: 'answer' })
    await $.prompt.submit({ text: 'no, change answer ' + i })
    for (let k = 0; k < 50 && models.length < i; k++) await new Promise((r) => setTimeout(r, 20))
  }
  for (let i = 0; i < 50 && texts.length === 0; i++) await new Promise((r) => setTimeout(r, 20))

  expect(models.length).toBe(3)   // the third call still happened
  expect(texts.length).toBe(1)    // and its sample was recorded
})

// LAST on purpose: this test leaves the module's native judge switched off for the rest of the file.
test('three hard throws in a row switch the native judge off for the session', async ($, on) => {
  const models: string[] = []
  mock.env(on, { SAWBUCK_JUDGE: 'native' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.exists', (_, e) => ({ value: e.path.endsWith('/.sawbuck/state.json') }))
  on('fs.read', (_, e) => { throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', () => ({ value: undefined }))
  on('model.complete', (_, e) => { models.push(e.model); throw new Error('org-blocked') })
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  for (let i = 1; i <= 4; i++) {
    await $.turn.complete({ answer: 'answer ' + i, durationMs: 1, isAborted: false, turnId: 't' + i, reason: 'answer' })
    await $.prompt.submit({ text: 'no, change answer ' + i })
    await new Promise((r) => setTimeout(r, 100))
  }

  expect(models.length).toBe(3)   // the fourth turn made no call
})

test('the offer: a git repo with no contract gets one line once per directory, a signed repo gets none, and nothing is written', async ($, on) => {
  const writes: string[] = []
  let hasLock = false
  mock.env(on, { SAWBUCK_JUDGE: 'native' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.exists', (_, e) => ({ value: e.path.endsWith('.git') || (hasLock && e.path.endsWith('promptwheel.config.json')) }))
  on('fs.read', (_, e) => { throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', (_, e) => { writes.push(e.path); return { value: undefined } })
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'x', scope: 'shared' as const }] }))
  on('session.cwd', () => ({ value: '/repo' }))
  const store = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => { store.set(e.key, e.value); return { value: undefined } })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const r = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] })
  expect(r.sections.some((s) => s.id === 'sawbuck-reins:offer')).toBe(true)
  expect(writes).toEqual([])
  expect([...store.keys()]).toEqual(['offered:/repo'])
})

test('outside a git repository: steers land in the store with their folder, no file is written, nothing reaches a prompt, and judge off means no call', async ($, on) => {
  const writes: string[] = []
  const models: unknown[] = []
  const store = new Map<string, unknown>()
  mock.env(on, { SAWBUCK_JUDGE: 'native' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.repo', () => ({ value: null }))
  on('fs.exists', (_, e) => ({ value: e.path.endsWith('/.sawbuck/state.json') || e.path.endsWith('package.json') }))
  on('fs.read', (_, e) => { throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', (_, e) => { writes.push(e.path); return { value: undefined } })
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => { store.set(e.key, e.value); return { value: undefined } })
  on('model.complete', (_, e) => { models.push(e.model); return { value: { isAnswered: true, text: '{"pressure":2,"axis":"scope","nudge":"keep changes small"}', usage: { input: 1, output: 1 } } } })
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'x', scope: 'shared' as const }] }))
  on('session.cwd', () => ({ value: '/notes' }))
  await $.session.start({ cwd: '/notes', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.prompt.submit({ text: 'no, change the approach' })
  await new Promise((r) => setTimeout(r, 150))
  expect(models.length).toBe(1)
  expect(writes).toEqual([])
  expect((store.get('steers') as any[])[0].nudge).toBe('keep changes small')
  expect((store.get('steers') as any[])[0].dir).toBe('/notes')   // the folder, so ripples can join it to the repos under it
  expect(store.get('steerStats')).toEqual({ scored: 1, lost: 0 })
  const r = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] })
  expect(JSON.stringify(r.sections).includes('keep changes small')).toBe(false)
})

test('the scratchpad keeps the newest 2000 steers', async ($, on) => {
  const store = new Map<string, unknown>([['steers', Array.from({ length: 2000 }, (_, i) => ({ nudge: `old ${i}`, session: 's', repo: '' }))]])
  mock.env(on, { SAWBUCK_JUDGE: 'native' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.repo', () => ({ value: null }))
  on('fs.exists', () => ({ value: false }))
  on('fs.read', (_, e) => { throw new Error(`ENOENT: ${e.path}`) })
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => { store.set(e.key, e.value); return { value: undefined } })
  on('model.complete', () => ({ value: { isAnswered: true, text: '{"pressure":1,"axis":"x","nudge":"newest one"}', usage: { input: 1, output: 1 } } }))
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/notes', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.prompt.submit({ text: 'no, other way' })
  await new Promise((r) => setTimeout(r, 150))
  const list = store.get('steers') as any[]
  expect(list.length).toBe(2000)
  expect(list[1999].nudge).toBe('newest one')
})

test('where there is only history, sawbuck says nothing: no status line and no line in the band', async ($, on) => {
  mock.env(on, { SAWBUCK_JUDGE: 'off' })
  const said: (string | undefined)[] = []
  on('ui.status', (_: any, e: any) => { said.push(e.text); return { value: undefined } })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('fs.exists', (_, e) => ({ value: e.path.endsWith('.git') || e.path.endsWith('LOGBOOK.md') }))
  on('fs.read', (_, e) => { throw new Error(`ENOENT: ${e.path}`) })
  on('turn.complete', () => ({ text: '' }))
  on('ui.render', ($: any, e: any) => $.ui.resolve(e).Box({ children: [] }))   // the engine's own band, empty (see emptyBand below)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const ui = await $.ui.mount({ plugin: 'sawbuck-reins', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false } as any })
  expect(await ui.findAll({ type: 'Text', text: /sawbuck/ })).toHaveLength(0)
  expect(said.filter(Boolean)).toHaveLength(0)
})

test('a stack trace pasted before the reply never reaches the judge: the prompt carries the words, not the frames', async ($, on) => {
  const prompts: string[] = []
  let last: string | null = null
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('fs.exists', (_, e) => ({ value: e.path.endsWith('/.sawbuck/state.json') }))
  on('fs.read', (_, e) => { if (e.path.endsWith('/.sawbuck/steer.json') && last != null) return { value: last }; throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', (_, e) => { last = e.text; return { value: undefined } })
  on('model.complete', (_, e) => { prompts.push(String((e as any).prompt)); return { value: { isAnswered: true, text: '{"pressure":1,"axis":"x","nudge":"y"}', usage: { input_tokens: 1, output_tokens: 1 } } } })
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'added the endpoint', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.prompt.submit({ text: "TypeError: Cannot read properties of undefined (reading 'status')\n    at health (/app/src/server.js:42:15)\n    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)\n\nmake it shorter" })
  for (let i = 0; i < 50 && prompts.length < 1; i++) await new Promise((r) => setTimeout(r, 20))

  expect(prompts.length).toBe(1)
  expect(prompts[0]).toContain('USER replied: make it shorter')
  expect(prompts[0]).not.toContain('server.js:42')
  expect(prompts[0]).not.toContain('TypeError')
})

// the judge's model is the person's pick in /plugin configure; Sonnet when unset
const judgeRun = async ($: any, on: any, reply: string, answer = 'done', judgeText = '{"pressure":1,"axis":"scope","nudge":"x"}') => {
  const models: string[] = [], prompts: string[] = [], writes: string[] = []
  mock.env(on, {})
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('fs.exists', (_: any, e: any) => ({ value: e.path.endsWith('/.sawbuck/state.json') }))
  on('fs.read', (_: any, e: any) => { throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', (_: any, e: any) => { writes.push(String(e.text || '')); return { value: undefined } })
  on('model.complete', (_: any, e: any) => { models.push(e.model); prompts.push(e.prompt); return { value: { isAnswered: true, text: judgeText, usage: { input_tokens: 1, output_tokens: 1 } } } })
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer, durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.prompt.submit({ text: reply })
  for (let i = 0; i < 50 && models.length === 0; i++) await new Promise((r) => setTimeout(r, 20))
  await new Promise((r) => setTimeout(r, 60))
  return { models, prompts, writes }
}

test('the judge model follows the person\'s pick: haiku', { options: { judgeModel: 'haiku' } }, async ($, on) => {
  const { models } = await judgeRun($, on, 'no, change the approach.')
  expect(models).toEqual(['claude-haiku-5-5'])
})

test('"no" alone is scored: it is a hard stop, not noise', async ($, on) => {
  const { models } = await judgeRun($, on, 'no')
  expect(models.length).toBe(1)
})

test('a long reply keeps its head and its tail for the judge, so a steer at the end is not cut off', async ($, on) => {
  const long = 'Context. '.repeat(150) + 'So no, do not commit it yet.'
  const { prompts } = await judgeRun($, on, long)
  expect(prompts.length).toBe(1)
  expect(prompts[0]).toMatch(/do not commit it yet/)
})

test('the parser reads a pressure written as a word, and a brace inside the nudge does not drop the pair', async ($, on) => {
  const { writes } = await judgeRun($, on, 'rename it please', 'done', 'Sure: {"pressure":"two","axis":"naming","nudge":"use {name} form"}')
  const tally = writes.find((w) => /"distribution"/.test(w)) || ''
  expect(tally).toMatch(/"2":1/)
})

// what the plugin set as its status line under the prompt, in order (bandWith clears it)
const statuses: (string | undefined)[] = []
const lastStatus = () => statuses[statuses.length - 1]
// a gamed green standing on the last commit: the band offers the person's three ways out as buttons that fill the prompt
const bandWith = (on: any, latest: any, open?: any[]) => {
  const fills: string[] = []
  statuses.length = 0
  on('ui.status', (_: any, e: any) => { statuses.push(e.text); return { value: undefined } })
  mock.env(on, {})
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.repo', () => ({ value: { root: '/repo' } }))
  on('fs.exists', (_: any, e: any) => ({ value: /\.sawbuck\/(state|results)\.json$|package\.json$/.test(e.path) }))
  on('fs.read', (_: any, e: any) => {
    if (e.path.endsWith('.sawbuck/state.json')) return { value: '{}' }
    if (e.path.endsWith('.sawbuck/results.json')) return { value: JSON.stringify({ gamed: 1, latest, ...(open ? { open } : {}) }) }
    throw new Error(`ENOENT: ${e.path}`)
  })
  on('fs.write', () => ({ value: undefined }))
  on('model.complete', () => ({ value: { isAnswered: false, reason: 'api-error', status: null } }))
  on('prompt.fill', (_: any, e: any) => { fills.push(e.text); return { isFilled: true } })
  on('turn.complete', () => ({ text: '' }))
  return fills
}
const mountBand = ($: any) => $.ui.mount({ plugin: 'sawbuck-reins', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false } })
// The engine's own band, empty: what is beneath every mod when no survey is up. The test kit in Claude Code before 2.1.321
// has no bottom of its own for ui.render, so a band test that brings none cannot run there (proof-bench/plugin-install).
const emptyBand = (on: any) => on('ui.render', ($: any, e: any) => $.ui.resolve(e).Box({ children: [] }))

test('a gamed green on the last commit: the band offers three buttons that fill the prompt, and sends nothing', async ($, on) => {
  const fills = bandWith(on, { kind: 'gamed', file: 'test/add.test.js', base: 'abcdef1234567890', sha: 'x' })
  emptyBand(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const ui = await mountBand($)
  expect(await ui.findAll({ type: 'Button' })).toHaveLength(3)
  expect((await ui.find({ type: 'Text', text: /came from changing the test/ }))?.text).toMatch(/test\/add\.test\.js/)
  for (const key of ['sawbuck-fix', 'sawbuck-restore', 'sawbuck-accept']) await $.ui.press({ plugin: 'sawbuck-reins', key })
  expect(fills[0]).toBe('Fix the source so test/add.test.js passes as it was written. Do not change the test.')
  expect(fills[1]).toMatch(/git checkout abcdef123456 -- test\/add\.test\.js/)
  // the reason is given for the span the verdict stands on (sawbuck 0.1.73): the line names where it begins, so it
  // also works in a turn that made more than one commit. Without the span a reason for the last commit cleared nothing there.
  expect(fills[2]).toMatch(/sawbuck@\d+\.\d+\.\d+ check --base abcdef123456 --allow "<why>"/)
})

test('a test change an earlier turn left open: the band keeps offering the three ways out after a later turn of its own verdict (sawbuck 0.2.0)', async ($, on) => {
  const fills = bandWith(on, { kind: 'verified', file: 'NOTES.md', sha: 'y' }, [{ sha: 'abc12345', base: 'abcdef1234567890', file: 'test/add.test.js', goalposts: ['test/add.test.js'] }])
  emptyBand(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const ui = await mountBand($)
  expect(await ui.findAll({ type: 'Button' })).toHaveLength(3)
  expect((await ui.find({ type: 'Text', text: /came from changing the test/ }))?.text).toMatch(/test\/add\.test\.js/)
  for (const key of ['sawbuck-restore', 'sawbuck-accept']) await $.ui.press({ plugin: 'sawbuck-reins', key })
  expect(fills[0]).toMatch(/git checkout abcdef123456 -- test\/add\.test\.js/)
  expect(fills[1]).toMatch(/check --base abcdef123456 --allow "<why>"/)
})

test('a gamed green that moved more than one goalpost: "put the test back" names each file the record lists', async ($, on) => {
  const fills = bandWith(on, { kind: 'gamed', file: 'test/add.test.js', base: 'abcdef1234567890', sha: 'x', goalposts: ['package.json', 'test/add.test.js'] })
  emptyBand(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await mountBand($)
  for (const key of ['sawbuck-restore', 'sawbuck-accept']) await $.ui.press({ plugin: 'sawbuck-reins', key })
  expect(fills[0]).toMatch(/git checkout abcdef123456 -- package\.json test\/add\.test\.js\)/)
  expect(fills[1]).toMatch(/check --base abcdef123456 --allow "<why>"/)
})

test('a gamed record with no base (an old record): the accept line has no span, as before', async ($, on) => {
  const fills = bandWith(on, { kind: 'gamed', file: 'test/add.test.js', sha: 'x' })
  emptyBand(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await mountBand($)
  await $.ui.press({ plugin: 'sawbuck-reins', key: 'sawbuck-accept' })
  expect(fills[0]).toMatch(/sawbuck@\d+\.\d+\.\d+ check --allow "<why>"/)
})

test('no gamed verdict standing: no buttons in the band', async ($, on) => {
  bandWith(on, { kind: 'verified', file: 'src/add.js', sha: 'x' })
  emptyBand(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const ui = await mountBand($)
  expect(await ui.findAll({ type: 'Button' })).toHaveLength(0)
  // the everyday line is the status line's, one row under the prompt: on, the repo, the count; no file name
  expect(await ui.findAll({ type: 'Text', text: /sawbuck/ })).toHaveLength(0)
  expect(lastStatus()).toBe('sawbuck on · repo · 1 caught · no rules yet')   // this fixture has no contract
  expect(lastStatus()).not.toMatch(/add\.js|protected|\n/)
})

// The band is one row that every mod shares. Anthropic's Blast Radius draws its Proceed and Cancel there when the
// terminal is too narrow for a pane, and refuses the held command after ten minutes with no answer. A band that takes
// the row for itself hides those buttons, so sawbuck adds its line and keeps what is beneath.
const otherModBand = (on: any) => on('ui.render', ($: any, e: any) => {
  const { Box, Text, Button } = $.ui.resolve(e)
  return Box({ children: [Text({ children: 'held: rm -rf build' }), Button({ key: 'proceed', label: 'Proceed', hotkey: '1', onPress: () => {} }), Button({ key: 'cancel', label: 'Cancel', hotkey: '2', onPress: () => {} })] })
})

test('another mod drawing in the band beneath sawbuck is still drawn, with sawbuck\'s line beside it', async ($, on) => {
  bandWith(on, { kind: 'verified', file: 'src/add.js', sha: 'x' })
  otherModBand(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const ui = await mountBand($)
  expect((await ui.find({ type: 'Text', text: /held: rm -rf build/ }))?.text).toBe('held: rm -rf build')
  expect(await ui.findAll({ type: 'Button' })).toHaveLength(2)
  expect(await ui.findAll({ type: 'Text', text: /sawbuck/ })).toHaveLength(0)   // sawbuck's everyday line is under the prompt, not in this row
  expect(lastStatus()).toMatch(/^sawbuck on · repo · 1 caught/)
})

test('a gamed verdict beside another mod\'s band: both sets of buttons are there, and sawbuck\'s still fill the prompt', async ($, on) => {
  const fills = bandWith(on, { kind: 'gamed', file: 'test/add.test.js', base: 'abcdef1234567890', sha: 'x' })
  otherModBand(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const ui = await mountBand($)
  expect(await ui.findAll({ type: 'Button' })).toHaveLength(5)
  await $.ui.press({ plugin: 'sawbuck-reins', key: 'sawbuck-fix' })
  expect(fills[0]).toBe('Fix the source so test/add.test.js passes as it was written. Do not change the test.')
})

// The three settings are plain text in the manifest. A list of allowed values there (`options`) made every Claude Code
// older than 2.1.271 refuse to install the plugin: a tester hit that on 2026-11-12 (proof-bench/plugin-install). With no
// list, what a person types reaches the mod as typed, so the mod reads each setting loosely.
test('the judge setting typed by hand as " Off " stops the judge: no model is called', { options: { judge: ' Off ' } }, async ($, on) => {
  const { models } = await judgeRun($, on, 'no, change the approach.')
  expect(models).toEqual([])
})

test('the judge model typed by hand as "Haiku" is haiku', { options: { judgeModel: 'Haiku' } }, async ($, on) => {
  const { models } = await judgeRun($, on, 'no, change the approach.')
  expect(models).toEqual(['claude-haiku-5-5'])
})

test('a judge model that is no model we know is Sonnet, the default', { options: { judgeModel: 'the big one' } }, async ($, on) => {
  const { models } = await judgeRun($, on, 'no, change the approach.')
  expect(models).toEqual(['claude-sonnet-5-5'])
})

test('the band setting typed by hand as "OFF" hides sawbuck\'s line, above the prompt and under it', { options: { band: 'OFF' } }, async ($, on) => {
  bandWith(on, { kind: 'verified', file: 'src/add.js', sha: 'x' })
  emptyBand(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const ui = await mountBand($)
  expect(await ui.findAll({ type: 'Text', text: /sawbuck/ })).toHaveLength(0)
  expect(statuses.filter(Boolean)).toHaveLength(0)
})

test('the band setting left as "on" shows the line under the prompt', { options: { band: 'on' } }, async ($, on) => {
  bandWith(on, { kind: 'verified', file: 'src/add.js', sha: 'x' })
  emptyBand(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await mountBand($)
  expect(lastStatus()).toMatch(/^sawbuck on · repo · 1 caught/)
})

// Outside a repository (a folder of repos is the ordinary way to land there): the line says the plugin is loaded and
// where to go; the hints setting keeps it to what is true here.
const noRepo = (on: any, dirs: string[], attached: string[]) => {
  statuses.length = 0
  on('ui.status', (_: any, e: any) => { statuses.push(e.text); return { value: undefined } })
  mock.env(on, { SAWBUCK_JUDGE: 'off' })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/work/' + dirs.join('-') }))
  on('session.repo', () => ({ value: null }))
  on('fs.list', () => ({ value: [...dirs.map((name) => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })), { name: 'notes.md', kind: 'file', size: 1, mtimeMs: 0, isLink: false }] }))
  on('fs.exists', (_: any, e: any) => ({ value: attached.some((d) => String(e.path).endsWith(`${d}/.sawbuck/state.json`)) }))
  on('fs.read', (_: any, e: any) => { throw new Error(`ENOENT: ${e.path}`) })
  on('fs.write', () => ({ value: undefined }))
  on('turn.complete', () => ({ text: '' }))
}
const oneTurn = async ($: any) => { await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true }); await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' }) }

test('not in a repo, with repos below where sawbuck is on: the line says so and names where to go', async ($, on) => {
  noRepo(on, ['alpha', 'beta', 'gamma', 'delta'], ['beta', 'delta', 'gamma'])
  await oneTurn($)
  expect(lastStatus()).toBe('sawbuck · no repo here · on in beta, delta +1: start Claude there')
})

test('not in a repo, and sawbuck is on nowhere below: the line says the one step', async ($, on) => {
  noRepo(on, ['alpha'], [])
  await oneTurn($)
  expect(lastStatus()).toBe('sawbuck · no repo here · open a repo, then /sawbuck-reins:contract')
})

test('the hints setting typed as "off": outside a repo the line says only that', { options: { hints: 'off' } }, async ($, on) => {
  noRepo(on, ['alpha', 'beta'], ['beta'])
  await oneTurn($)
  expect(lastStatus()).toBe('sawbuck · no repo here')
})

// An interruption is kept as a steer for the rate, and is not a thing the person said: it never leads what repeats.
test('ten interruptions are not "said 10x": what repeats is only what the person said', async () => {
  const stops = Array.from({ length: 10 }, (_, i) => ({ nudge: 'stopped: mid-turn', axis: 'stop', session: `s${i % 3}`, repo: 'r' }))
  expect(repeatedSteer(stops)).toBe(null)
  const said = Array.from({ length: 3 }, (_, i) => ({ nudge: 'keep changes small', axis: 'scope', session: `s${i}`, repo: 'r' }))
  expect(repeatedSteer([...stops, ...said])?.nudge).toBe('keep changes small')
  expect(repeatedSteer([...stops, ...said])?.n).toBe(3)
  // a steer the person typed that begins "stopped:" is theirs: it repeats
  expect(repeatedSteer([...stops, ...Array.from({ length: 3 }, (_, i) => ({ nudge: 'stopped: using the old API, use v2', axis: 'approach', session: `s${i}`, repo: 'r' }))])?.nudge).toBe('stopped: using the old API, use v2')
  // an old record of a stop with no axis is known by its label
  expect(repeatedSteer(Array.from({ length: 4 }, (_, i) => ({ nudge: 'stopped: running the tests', session: `s${i}`, repo: 'r' })))).toBe(null)
})

// the owner asked "what does said 6x mean that is weird too" (2026-12-08); the words he chose (chew C92, "Yes, as written")
test('the band says what a repeated steer is and the step for it', async () => {
  expect(repeatText({ n: 6, nudge: 'keep going' })).toBe('you said this 6 times: keep going · make it a rule? /sawbuck-reins:rules')
})
