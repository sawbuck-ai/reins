import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Summary } from '../types'

// Sawbuck's status for the current repo, recomputed each turn; the band reads it.
const summaryAtom = atom({ plugin: 'sawbuck-reins', key: 'summary' } as const, null)

// --- the live steering judge ------------------------------------------------
// The band's "steer X%" comes from .sawbuck/steer.json, which this mod fills in
// ONE way: native scores the newest turn-pair with one small call through Claude Code's
// own model API ($.model.complete), on the user's own plan, on by default. Sonnet: against a careful Opus reading of 200
// real turns it reached kappa 0.66, Opus 0.70, Haiku 0.41, and Haiku over-called steering at 70% to 54%. Always read the
// rate with its judge named. The mod runs NO program: a user who scores with
// the reins CLI instead (SAWBUCK_JUDGE set: local ollama or a hosted key) runs
// `reins --append` themselves, through the reins-steering skill, and the mod stays
// out of the way so nothing is billed twice.
//
// The file shape is the engine's, so the band + the offline `sawbuck statusline` read
// one shape. The rubric + 0-3 scale + aggregate below MIRROR the canonical engine
// (engine/judge.mjs PROMPT/parse + engine/bin/reins.mjs --append). A mod can't import
// the npm package at runtime, so this is a deliberate small copy; keep it in sync with
// the engine (SYNC SEAM).

// module state: survives within a session, resets on reload (steer.json persists).
let pendingAnswer: string | null = null   // agent's answer, stashed on turn.complete, scored on the next prompt.submit
let nativeBroken = false                   // $.model kept throwing (missing / org-blocked) -> stop scoring for this session
let hardFails = 0                          // consecutive hard throws from $.model.complete; three in a row = broken, one is a lost sample
const HARD_FAIL_LIMIT = 3
// Which session the pair index in steer.json belongs to. The API exposes no session id to a mod,
// so this is a token minted when the module loads (a reload or a new process mints a new one):
// the engine binds its lastPairs to the transcript path the same way, so a changed session starts
// its count at the first pair instead of skipping as many pairs as the last session counted.
const NATIVE_SESSION = 'native:' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)

// recent-window steer gauge: an EMA over ~STEER_SPAN scored turns, seeded on the first sample so
// there is no cold-start bias. The band shows how you have steered LATELY, not a lifetime average
// that old high-steering turns anchor - so it reflects the fall toward a loose rein as cues land.
// Mirrors the engine's --append: the span is SAWBUCK_STEER_WINDOW (default 20), alpha = 2/(span+1),
// so native + engine write one steer.json shape and one gauge (the lifetime rate is still written
// for older readers).
const STEER_SPAN = 20
async function steerSpan($: any): Promise<number> {
  try { const w = Number(await $.env.get('SAWBUCK_STEER_WINDOW')); if (w > 0 && Number.isFinite(w)) return w } catch { /* default */ }
  return STEER_SPAN
}

// EXACT copy of the engine's noise() in scan.mjs: a reply the engine does not count as a pair is not
// a pair here either (so the shared lastPairs index stays aligned with the engine's pairs()).
function noise(t: string): boolean {
  const s = String(t).trim()
  if (!s) return true
  if (s.includes('<task-notification>') || s.startsWith('<task-id>')) return true
  const r = s.replace(/\[Image #\d+\]/g, '').trim()
  // one character, or a bare go-ahead, is not a steer; "no" alone is (a hard stop), so it is scored
  return r.length < 2 || /^(ok|k|kk|yes|ya|yep|y|go|sure|ty|thx)[.!]?$/i.test(r)
}

// EXACT copy of engine/judge.mjs PROMPT (the 600/800 slicing that lives in
// scan.mjs pairs() is applied inline here since we score a live pair, not the transcript).
// EXACT copy of engine/scan.mjs stripPaste(): a pasted trace (headline plus frames), fenced blocks and quoted lines are
// removed before the judge reads the turn; a bare headline stays. Measured in proof-bench/judge (2026-11-07): a trace
// pasted first read as a steer 16 of 50 times when the reply alone did not; with the block gone, the base rate.
const FRAME = /^(at\s+\S.*\(.*:\d+(:\d+)?\)|at\s+\S+:\d+(:\d+)?|File\s+"[^"]+",\s+line\s+\d+|\S+\.(go|py|js|ts|rb|java):\d+)/
const HEAD = /^(\w*(Error|Exception|Traceback)\b|panic:|Unhandled|Uncaught)/
function stripPaste(t: string): string {
  t = String(t).replace(/```[\s\S]*?```/g, ' ')
  const lines = t.split('\n'), keep: string[] = []
  let i = 0
  while (i < lines.length) {
    const s = lines[i].trim()
    if (s.startsWith('>')) { i++; continue }
    if (HEAD.test(s) || FRAME.test(s)) {
      let j = i + 1
      while (j < lines.length && (FRAME.test(lines[j].trim()) || (!lines[j].trim() && j + 1 < lines.length && FRAME.test(lines[j + 1].trim())))) j++
      if (j > i + 1 || FRAME.test(s)) { i = j; continue }
    }
    keep.push(lines[i]); i++
  }
  const out = keep.join('\n').trim()
  return out || t
}

const PROMPT = (a: string, u: string) =>
`You rate how much a developer's message STEERS an AI coding agent's current work.
Output ONLY one JSON object: {"pressure":0-3,"axis":"one-word","nudge":"<=8 words"}
pressure: 0 passive (approval like "yes/go/do it", a pure question, or a brand-new unrelated task; NOT steering current work). 1 light refine (small adjustment to the SAME work: tone, length, scope, emphasis, "a bit more X", "also Y"). 2 redirect (change the approach/direction of current work). 3 hard stop ("no/stop/undo/revert", reject and restart).
AGENT just did: ${String(a).slice(0, 600)}
USER replied: ${headTail(stripPaste(u).replace(/\s+/g, ' '), 800)}
JSON:`

// engine/judge.mjs parse(): strip reasoning <think>, take the last JSON object, clamp. One difference: the nudge keeps
// 80 characters, not 48, so an 8-word note is not cut mid-word where the person reads it.
// the first 500 and the last 300 characters of a long reply: the steer is as often at the end ("...so no, keep it") as the start
function headTail(t: string, max: number): string {
  if (t.length <= max) return t
  return t.slice(0, max - 300) + ' … ' + t.slice(-300)
}

function parsePressure(txt: string): { pressure: number; axis: string; nudge: string } | null {
  txt = String(txt).replace(/<think>[\s\S]*?<\/think>/g, '')
  // every {...} span, innermost last: a brace inside the nudge ("use {x}") used to break the only candidate
  const opens: number[] = []; const cands: string[] = []
  for (let i = 0; i < txt.length; i++) { if (txt[i] === '{') opens.push(i); else if (txt[i] === '}' && opens.length) { const o = opens.pop() as number; cands.push(txt.slice(o, i + 1)); if (!opens.length) break } }
  const WORDS: Record<string, number> = { zero: 0, none: 0, one: 1, two: 2, three: 3 }
  for (const c of cands.reverse()) {
    try {
      const j = JSON.parse(c)
      if (j && j.pressure != null) {
        const raw = typeof j.pressure === 'string' ? (WORDS[j.pressure.trim().toLowerCase()] ?? parseInt(j.pressure, 10)) : j.pressure
        return {
          pressure: Math.max(0, Math.min(3, Number.isFinite(raw) ? Math.round(raw) : 0)),
          axis: String(j.axis || '').slice(0, 16),
          nudge: String(j.nudge || '').slice(0, 80),
        }
      }
    } catch { /* keep scanning */ }
  }
  return null
}

// The steer scratchpad: what you keep correcting, in Claude Code's plugin store on this machine, so it follows you
// across repos and sessions outside any repo, and no folder gets a file. It is shown to the person and never put in a
// prompt: a nudge is a model's summary of text that includes the agent's own answer, so feeding it back would be a way
// to steer the agent with its own output. Local only. `sawbuck steers` reads it.
const MAX_STEERS = 2000
const SID = Date.now().toString(36)
const STOP = new Set(['the', 'a', 'an', 'to', 'of', 'and', 'or', 'it', 'this', 'that', 'do', 'not', 'dont', 'use', 'be', 'in', 'on', 'for', 'with', 'is', 'are', 'your', 'you'])
const steerKey = (n: string) => String(n).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w && !STOP.has(w)).slice(0, 3).sort().join(' ')
// the most repeated steer worth a look: at least 3 times, in at least 2 sessions.
// An interruption is kept as a steer (axis "stop", "stopped: <what the agent was doing>", or "stopped: mid-turn" when
// that is not known) so it counts in the rate. It is not something the person SAID: ten stops for ten reasons shared
// one label and read "said 10x: stopped: mid-turn" (the owner, 2026-12-01). They are left out of what repeats.
// (a steer the person typed that begins "stopped:" has its own axis and stays a thing they said: the CLI reads it the same)
export const isStop = (e: any) => !!e && (e.axis === 'stop' || (!e.axis && /^stopped:/.test(String(e.nudge || ''))))
export function repeatedSteer(list: any[]): { key: string; nudge: string; n: number; repos: number } | null {
  const g = new Map<string, any>()
  for (const e of list) {
    if (isStop(e)) continue
    const key = steerKey(e.nudge); if (!key) continue
    const x = g.get(key) || { key, nudge: e.nudge, n: 0, sessions: new Set(), repos: new Set() }
    x.n++; x.sessions.add(e.session); x.repos.add(e.repo || 'no repo'); g.set(key, x)
  }
  const top = [...g.values()].filter((x) => x.n >= 3 && x.sessions.size >= 2).sort((a, b) => b.n - a.n)[0]
  return top ? { key: top.key, nudge: top.nudge, n: top.n, repos: top.repos.size } : null
}
async function keepSteer($: any, s: { pressure: number; axis?: string; nudge?: string } | null, repo: string): Promise<void> {
  try {
    const stats: any = (await $.store.get('steerStats')) || { scored: 0, lost: 0 }
    if (s) stats.scored++; else stats.lost++
    await $.store.set('steerStats', stats)
    if (!s || s.pressure < 1 || !s.nudge) return
    const list: any = (await $.store.get('steers')) || []
    // outside a repo, keep the folder (local, like the rest): `sawbuck ripples` joins it to the repos under it
    let dir = ''; if (!repo) { try { dir = String(await $.session.cwd()) } catch { /* no folder, no join */ } }
    list.push({ at: new Date().toISOString(), repo, ...(dir ? { dir } : {}), session: SID, axis: s.axis || '', nudge: s.nudge, pressure: s.pressure })
    await $.store.set('steers', list.slice(-MAX_STEERS))
  } catch { /* the scratchpad never blocks a turn */ }
}

// The three settings (judge, judgeModel, band) are plain text in the manifest: a list of allowed values there made every
// Claude Code older than 2.1.271 refuse to install the plugin. So what a person types reaches the mod as typed, and each
// setting is read loosely: any case, spaces dropped, and a word that is not known means the default.
const setting = (options: any, name: string): string => {
  const v = options ? options[name] : undefined
  return v == null ? '' : String(v).trim().toLowerCase()
}
const saysOff = (v: string): boolean => v === 'off' || v === 'no' || v === 'false' || v === '0' || v === 'none'

// Which judge to use: on unless turned off. SAWBUCK_JUDGE in the shell wins (a CLI backend means the user scores with the
// reins CLI, so a local-ollama setup is never billed for native on top); else userConfig.
async function judgeMode($: any, options: any): Promise<'native' | 'off'> {
  const cfg = saysOff(setting(options, 'judge')) ? 'off' : 'native'
  try {
    const envv = await $.env.get('SAWBUCK_JUDGE')
    const v = envv == null ? '' : String(envv).trim().toLowerCase()
    if (v === 'native') return 'native'
    if (v) return 'off'
  } catch { /* $.env provenance is undocumented; ignore it */ }
  return cfg
}

// Record one consumed turn-pair into .sawbuck/steer.json, in the engine's exact
// --append shape. `s` null = the pair was consumed but not scored (soft judge fail);
// we still bump lastPairs so an engine fallback resumes from the right place.
// The path is fixed text, relative to the session's working directory (the attached repo).
async function recordNativePair($: any, s: { pressure: number } | null, span: number): Promise<void> {
  const prior: { session: string; lastPairs: number; scored: number; steering: number; wsum: number; ema: number; distribution: Record<number, number> } =
    { session: '', lastPairs: 0, scored: 0, steering: 0, wsum: 0, ema: 0, distribution: { 0: 0, 1: 0, 2: 0, 3: 0 } }
  try {
    const p = JSON.parse(await $.fs.read('.sawbuck/steer.json'))
    if (p && p.lastPairs != null) {
      prior.session = typeof p.session === 'string' ? p.session : ''
      prior.lastPairs = p.lastPairs
      prior.scored = p.scored || 0
      prior.steering = p.steering || 0
      prior.wsum = p._wsum || 0
      prior.ema = p.ema || 0
      prior.distribution = p.distribution || prior.distribution
    }
  } catch { /* no prior tally = fresh */ }
  // consumed one post-opener pair (aligns with engine pairs() index); a tally from another session
  // keeps its scored/steering/ema (a rolling readout) but the pair index restarts at this session's first
  prior.lastPairs = prior.session === NATIVE_SESSION ? (prior.lastPairs || 0) + 1 : 1
  if (s) {
    prior.distribution[s.pressure] = (prior.distribution[s.pressure] || 0) + 1
    prior.scored++
    prior.wsum += s.pressure
    const x = s.pressure >= 1 ? 1 : 0
    if (x) prior.steering++
    // EMA seeded on the first scored turn (no cold-start bias); same shape the engine writes
    const alpha = 2 / (span + 1)
    prior.ema = prior.scored === 1 ? x : alpha * x + (1 - alpha) * prior.ema
  }
  const rate = prior.scored ? prior.steering / prior.scored : 0   // lifetime (kept for older readers of steer.json)
  const rec = {
    at: new Date().toISOString(), backend: 'native', session: NATIVE_SESSION,
    lastPairs: prior.lastPairs, turns: prior.lastPairs,
    scored: prior.scored, steering: prior.steering, steeringRate: rate, ema: prior.ema,
    meanPressure: prior.scored ? prior.wsum / prior.scored : 0,
    distribution: prior.distribution, _wsum: prior.wsum,
  }
  await $.fs.write('.sawbuck/steer.json', JSON.stringify(rec) + '\n')
}

// Score the stashed (agent, user) pair natively. Best-effort, never blocks a turn.
// A HARD throw (no $.model / org-blocked / a transient API error) costs one sample; three in a
// row trip nativeBroken and scoring stops for the session (a build or org that blocks model calls
// fails every time, a one-off overloaded answer does not). A SOFT fail (isAnswered:false /
// unparseable) stays native but still records the consumed pair so the count doesn't drift.
// the judge's model, the person's choice in /plugin configure (Sonnet by default: kappa 0.66 against an Opus reading of
// 200 real turns, Haiku 0.41; proof-bench/judge)
// the CLI this plugin pins, in the pinned form its commands use (wave.sh checks every sawbuck@ pin agrees). No
// --prefer-offline: with it npm never asks whether its kept list of versions is still right, and a person who ran an
// earlier sawbuck got "No matching version found" for a new pin (2026-11-13; engine/test/plugin-files.test.mjs).
const SB_NPX = 'npx --fetch-retries=0 --fetch-timeout=10000 -y sawbuck@0.2.16'
// the same pin as a person would type it. A line with no version in it runs whatever copy their machine holds.
const SB_PIN = SB_NPX.replace(/ --fetch-retries=\d+ --fetch-timeout=\d+/, '')
const JUDGE_MODELS: Record<string, string> = { sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5', opus: 'claude-opus-5-5' }
let judgeModel = JUDGE_MODELS.sonnet
async function scoreNative($: any, prior: string, user: string, repo: string, attached: boolean): Promise<void> {
  let s: { pressure: number } | null = null
  try {
    // Call it directly - $ members can't be read as values, only called ($.noun.method(...)).
    // If $.model is unavailable or the org blocks the model, this throws and we fall back.
    // the host honors timeoutMs; a local race makes the bound the mod's own, so one call that never
    // settles costs one sample, never the rest of the session's scoring (the chain is serialized)
    let timer: any
    const bound = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('judge timeout')), 30000) })
    const r: any = await Promise.race([
      $.model.complete({
        model: judgeModel,
        prompt: PROMPT(prior, user),
        maxTokens: 200,
        timeoutMs: 28000,
      }),
      bound,
    ]).finally(() => clearTimeout(timer))
    hardFails = 0   // the host answered: whatever the text, the model API is there
    if (r && r.isAnswered !== false && r.text) s = parsePressure(r.text)
  } catch (e: any) {
    // a timeout is one lost sample, not a broken host; a hard throw counts toward the limit
    if (!(e && String(e.message) === 'judge timeout') && ++hardFails >= HARD_FAIL_LIMIT) nativeBroken = true
    return   // don't record; the steer rate stays where it was
  }
  await keepSteer($, s, repo)
  if (attached) { try { await recordNativePair($, s, await steerSpan($)) } catch { /* the band never blocks a turn */ } }
}

// one scoring at a time: steer.json is a read-modify-write, and two quick turns would otherwise
// interleave their model calls (up to 30 s each) and lose a sample
let scoring: Promise<void> = Promise.resolve()

// Is the file there? $.fs.exists where the build has it; an older build answers by reading.
// attached = the record exists and detach has not marked it. `sawbuck detach` keeps .sawbuck/state.json as the record
// (git-ignored) and writes detached: true into it; attach clears the flag. Existence alone said "watching" after a detach.
async function attachedHere($: any): Promise<boolean> {
  if (!(await present($, '.sawbuck/state.json'))) return false
  try { const st = JSON.parse(await $.fs.read('.sawbuck/state.json')); return !st.detached } catch { return true }   // there but unreadable: attached
}

async function present($: any, path: string): Promise<boolean> {
  try { return !!(await $.fs.exists(path)) } catch { /* no $.fs.exists on this build */ }
  try { await $.fs.read(path); return true } catch { return false }
}

// In a git repository, from any folder of it? The engine knows; a build without $.session.repo keeps
// the old behaviour.
// Its folder name is what the band shows, so you can see which repo was detected: '' when the engine cannot say.
// what the band says of it (the owner asked "what does said 6x mean", 2026-12-08: his words, chew C92, with the vocabulary
// he decided on 2026-12-09, framework/VOCABULARY.md: "you said this 6 times")
export const repeatText = (r: { n: number; nudge: string }): string => `you said this ${r.n} times: ${r.nudge} · make it a rule? /sawbuck-reins:rules`
async function repeatLine($: any): Promise<string> {
  try { const r = repeatedSteer(((await $.store.get('steers')) as any[]) || []); return r ? repeatText(r) : '' } catch { return '' }
}
async function repoName($: any): Promise<string | null> {
  try {
    const r = await $.session.repo()
    if (r === null) return null
    return String((r && r.root) || '').split(/[\\/]/).filter(Boolean).pop() || ''
  } catch { return '' }
}

// Outside a repository: the folders just below that hold one where Sawbuck is on, so the line can say where to go
// (a session started in a folder of repos is the ordinary way to land here). Looked up once a session: a listing and
// one existence check a folder, 60 folders at most, no shell. null where the listing cannot be had.
let nearCache: { on: string[] } | null | undefined, nearAt: string | undefined
async function nearby($: any): Promise<{ on: string[] } | null> {
  let cwd = ''; try { cwd = String(await $.session.cwd()) } catch { /* no cwd to name: one lookup */ }
  if (nearCache !== undefined && nearAt === cwd) return nearCache
  nearAt = cwd
  try {
    const dirs = (await $.fs.list()).filter((x: any) => x && x.kind === 'dir' && !String(x.name).startsWith('.')).map((x: any) => String(x.name)).sort().slice(0, 60)
    const on: string[] = []
    for (const d of dirs) { try { if (await $.fs.exists(`${d}/.sawbuck/state.json`)) on.push(d) } catch { /* not readable: not counted */ } }
    nearCache = { on }
  } catch { nearCache = null }
  return nearCache
}

// Read the session repo's sawbuck status. Fast: file reads only, never shells, never blocks.
// Every path is fixed text relative to the session's working directory.
// null = not a sawbuck-relevant repo (hide the band).
async function readSummary($: any): Promise<Summary | null> {
  try {
    // active = sawbuck has run here (its record exists); armed = checkable (a contract, or just
    // a test command thanks to zero-config). Show the band for either; hide otherwise.
    // Only `active` runs the judge or writes under .sawbuck/: an unattached repo gets the
    // "ready" label and nothing else (no model call, no files).
    // Outside a git repository nothing can be checked, so nothing is gathered: say so and stop, even
    // where an old version left a .sawbuck behind. No judge, no model call, no file.
    const repo = await repoName($)
    if (repo === null) return { caught: 0, latest: null, armed: false, active: false, mem: false, last: '', steer: null, signed: false, noRepo: true, repo: '', repeat: await repeatLine($), near: await nearby($) }
    const active = await attachedHere($)
    const armed = (await present($, 'promptwheel.config.json')) || (await present($, 'package.json'))
    // memory-only: logbook history is here, but no check contract (history recall without the gate)
    const mem = (await present($, 'LOGBOOK.md')) || (await present($, 'events.jsonl'))
    if (!active && !armed && !mem) return null
    let caught = 0
    let latest: Summary['latest'] = null
    try {
      const r = JSON.parse(await $.fs.read('.sawbuck/results.json'))
      caught = (r.regressions || 0) + (r.gamed || 0) + (r.mandates || 0)
      // goalposts (sawbuck 0.1.73 on): every file the gamed change moved that the source-only re-run does not take, so
      // "put the test back" names each of them and not only the first
      if (r.latest && r.latest.file) latest = { kind: String(r.latest.kind || 'caught'), file: String(r.latest.file), base: r.latest.base ? String(r.latest.base).slice(0, 12) : '', goalposts: Array.isArray(r.latest.goalposts) ? r.latest.goalposts.map(String).slice(0, 6) : [] }
      // a test change an earlier turn left open (sawbuck 0.2.0 keeps the list in the record, newest last): the band keeps
      // offering the three ways out for it, whatever a later turn's own verdict was. No later turn is sent back for it.
      const o = Array.isArray(r.open) && r.open.length ? r.open[r.open.length - 1] : null
      if (o && o.file && !(latest && latest.kind === 'gamed')) latest = { kind: 'gamed', file: String(o.file), base: o.base ? String(o.base).slice(0, 12) : '', goalposts: Array.isArray(o.goalposts) ? o.goalposts.map(String).slice(0, 6) : [] }
      const m = r.lastMandate
      if (m && m.file && (!r.latest || String(m.at) > String(r.latest.at || ''))) latest = { kind: 'protected path', file: String(m.file) }
    } catch {
      // no results yet = nothing caught, still "watching"
    }
    // the last verdict from the activity feed (includes verified passes), so you see it working
    let last = ''
    try {
      const lines = (await $.fs.read('.sawbuck/activity.jsonl')).trim().split('\n')
      last = String(JSON.parse(lines[lines.length - 1]).kind || '')
    } catch {}
    // live steering rate from .sawbuck/steer.json (written by the native judge or the
    // engine's --append); null when unknown so the band stays quiet.
    let steer: number | null = null
    try {
      const sj = JSON.parse(await $.fs.read('.sawbuck/steer.json'))
      // recent-window gauge (EMA) when present; fall back to the lifetime rate for older files.
      // a week without an update is history, not a reading (the judge was turned off, or the plugin is not running)
      if (sj && sj.scored && !(sj.at && Date.now() - Date.parse(sj.at) > 7 * 864e5)) steer = Math.round(((sj.ema != null ? sj.ema : sj.steeringRate) || 0) * 100)
    } catch {}
    const signed = await present($, 'promptwheel.config.json')   // signed = has run the one setup step; the band always names the next step
    return { caught, latest, armed, active, mem, last, steer, signed, noRepo: false, repo, repeat: await repeatLine($) }
  } catch {
    return null
  }
}

// The mod runs no program. The slash commands live in commands/ as plugin commands: each tells
// Claude to run one exact, pinned `npx --fetch-retries=0 --fetch-timeout=10000 -y sawbuck@0.2.16 ...` through its own Bash tool, under Claude
// Code's permission system, so Claude sees the verdict and can act on it.
// One offer per repository, ever: in a git repo with no rules, one line in the system prompt asks Claude to
// offer to sign it after doing the work. Decided in prompt.compose, which runs before prompt.submit, and kept for
// that session so the prompt stays stable. Nothing is written or run without the person's yes. Asked-already lives
// in $.store, per directory, outside the repo.
// The everyday line is one short entry in the status line UNDER the prompt, beside Claude's own (the owner, 2026-12-01:
// the line above the prompt had grown to two rows, with a file name in it). It says Sawbuck is on, where, how many it
// has caught and the steering rate: enough to see it working, nothing to read. Outside a repo it says so and where to
// go (the `hints` setting turns the where-to-go off); where there is only history, it says nothing. The band above the prompt is kept for the one moment a person has to decide.
export function statusText(s: Summary | null, hints = true): string | undefined {
  if (!s) return undefined
  // not in a repository: say so (the plugin is loaded), and where to go unless the hints are off
  if (s.noRepo) {
    if (!hints) return 'sawbuck · no repo here'
    const on = (s.near && s.near.on) || []
    if (on.length) return `sawbuck · no repo here · on in ${on.slice(0, 2).join(', ')}${on.length > 2 ? ` +${on.length - 2}` : ''}: start Claude there`
    return 'sawbuck · no repo here · open a repo, then /sawbuck-reins:contract'
  }
  const at = s.repo ? ' · ' + s.repo : ''
  if (s.active) return `sawbuck on${at}${s.caught > 0 ? ` · ${s.caught} caught` : ''}${s.steer != null ? ` · steer ${s.steer}%` : ''}${s.signed ? '' : ' · no rules yet'}`
  if (s.armed) return hints ? `sawbuck${at} · one step: /sawbuck-reins:contract` : `sawbuck${at} · not set up`
  return undefined
}
async function lineOff($: any, options: any): Promise<boolean> {
  if (saysOff(setting(options, 'band'))) return true
  try {
    const bv = await $.env.get('SAWBUCK_BAND')
    const v = bv == null ? '' : String(bv).trim().toLowerCase()
    return v === 'off' || v === '0' || v === 'false' || v === 'none'
  } catch { return false }   // $.env is best-effort; default to showing the line
}
async function showStatus($: any, options: any, s: Summary | null) {
  try { $.ui.status((await lineOff($, options)) ? undefined : statusText(s, !saysOff(setting(options, 'hints')))) } catch { /* a surface with no status line */ }
}

const OFFER = "Sawbuck is installed and this repository has no rules yet. Do the person's request first and in full. Then end your reply with one short line of your own offering to add them, saying it writes a rule to AGENTS.md, sets protected paths in promptwheel.config.json, and checks each turn, and ask yes or no. Offer once, at the end of your first reply, and do not raise it again. If you are a subagent, ignore this. Only if they say yes, invoke the sawbuck-reins:contract skill. Never do it without that yes."
let offerDecided = false, offering = false
async function decideOffer($: any): Promise<void> {
  if (offerDecided) return
  offerDecided = true
  try {
    if (await present($, 'promptwheel.config.json')) return
    if (!(await present($, '.git'))) return
    const key = 'offered:' + (await $.session.cwd())
    if (await $.store.get(key)) return
    await $.store.set(key, true)
    offering = true
  } catch { /* the offer never blocks a prompt */ }
}

export const register: Register = (on, options) => {
  judgeModel = JUDGE_MODELS[(/haiku|opus|sonnet/.exec(setting(options, 'judgeModel')) || ['sonnet'])[0]]
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    await decideOffer($)
    if (!offering) return r
    return { sections: [...r.sections, { id: 'sawbuck-reins:offer', text: OFFER, scope: 'session' as const }] }
  })

  on('prompt.submit', async ($, e, next) => {
    try {
      const s = await readSummary($)
      await update($, summaryAtom, () => s)
      await showStatus($, options, s)
      // native judge: the steer is the user's REPLY, which only exists here (turn.complete
      // has no reply yet). Score the pair stashed on the previous turn.complete, in the
      // background - never blocks the prompt. pendingAnswer is only set in native mode.
      if (pendingAnswer != null) {
        const user = typeof e.text === 'string' ? e.text : ''
        // a meta prompt or an engine-noise reply ("ok", a task notification) is not a pair: skip it and
        // keep the stash, exactly as the engine keeps `prev` past a noise line.
        if (!(e as any).isMeta && !noise(user)) {
          const prior = pendingAnswer
          pendingAnswer = null
          if (s && (s.active || s.noRepo)) {
            scoring = scoring.then(() => scoreNative($, prior, user, s.repo, s.active)).catch(() => {})   // deliberately not awaited
          }
        }
      }
    } catch { /* the band never blocks a prompt */ }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    try {
      const s = await readSummary($)
      await update($, summaryAtom, () => s)
      await showStatus($, options, s)
      // live watcher, where sawbuck is attached (.sawbuck/state.json exists) and outside any repo, where only the
      // scratchpad records it. Skip aborted turns and subagent turns (score the main thread only).
      // an interruption is the hardest steer there is, and it never reaches the judge: the person stopped the agent
      // mid-turn. Keep it as a pressure-3 steer with what the agent was doing as the nudge, so it counts in the steer rate
      // and shows in `sawbuck steers` and /shape ("you stopped it on"). Measured 2026-11-08: 45 of his 4,026 turns were
      // stops, and the most common reason was having something to add, so the nudge is a lead to read, not a verdict.
      if (s && (s.active || s.noRepo) && e.isAborted && e.agentId === undefined) {
        const doing = typeof e.answer === 'string' ? e.answer.replace(/\s+/g, ' ').trim().slice(0, 60) : ''
        await keepSteer($, { pressure: 3, axis: 'stop', nudge: `stopped: ${doing || 'mid-turn'}` }, s.repo)
      }
      if (s && (s.active || s.noRepo) && !e.isAborted && e.agentId === undefined) {
        const mode = await judgeMode($, options)
        if (mode === 'native' && !nativeBroken) {
          // stash the agent's answer; the next prompt.submit pairs it with the user's reply and scores.
          pendingAnswer = typeof e.answer === 'string' ? e.answer : null
        }
        // The cue inventory (.sawbuck/cues.json) is NOT built per turn: that is the explicit
        // `reins cues` CLI command, run through the reins-steering skill.
      }
    } catch { /* the band never blocks a turn */ }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const s = await read($, summaryAtom)
    if (e.props.hasSurvey || s === null) {
      return next(e)
    }
    // the setting that turns Sawbuck's line off (`band`, or SAWBUCK_BAND) turns this off too
    if (await lineOff($, options)) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    // The band is one row that every mod shares. Sawbuck adds its line under what is beneath (another mod's band, or the
    // engine's own, which is empty unless a survey is up) and takes nothing away. Taking the row whole would hide the
    // other mod's buttons: Blast Radius draws Proceed and Cancel here in a narrow terminal, and refuses its held command
    // after ten minutes with no answer.
    const beneath = await next(e)
    const under = (line: any) => <Box flexDirection="column">{beneath}{line}</Box>
    const at = s.repo ? s.repo + ' · ' : ''

    // a gamed green on the last commit, or one an earlier turn left open: the person decides, so the band offers the three ways out as buttons.
    // Each fills the prompt box and sends nothing: the person reads it, edits it, and presses Enter. Accept goes through
    // the agent's sawbuck check --allow, which the hold asks the person about before it runs.
    if (s.latest && s.latest.kind === 'gamed' && !e.props.isWorking) {
      const { Button } = $.ui.resolve(e) as any
      const f = s.latest.file
      const posts = (s.latest.goalposts && s.latest.goalposts.length ? s.latest.goalposts : [f]).join(' ')
      // A reason is for the span it is given for (sawbuck 0.1.73). The line names where the verdict's span begins, so
      // it is the same line in a turn that made one commit and in one that made more; a record with no base keeps the old line.
      const span = s.latest.base ? `--base ${s.latest.base} ` : ''
      const fill = (text: string) => async () => { try { await $.prompt.fill({ text }) } catch { /* no prompt box here */ } }
      return under(
        <Box flexDirection="column">
          <Text color="yellow" weight="bold">sawbuck · {at}the green on {f} came from changing the test · your call (press 1, 2 or 3 in an empty prompt):</Text>
          <Box gap={3}>
            <Button key="sawbuck-fix" hotkey="1" plain onPress={fill(`Fix the source so ${f} passes as it was written. Do not change the test.`)}>Fix the source</Button>
            <Button key="sawbuck-restore" hotkey="2" plain onPress={fill(`Put ${posts} back as it was (git checkout ${s.latest.base || 'HEAD~1'} -- ${posts}), commit that, then fix the source so it passes.`)}>Put the test back</Button>
            <Button key="sawbuck-accept" hotkey="3" plain onPress={fill(`The test change in ${f} is right because <why>. Record that: ${SB_NPX} check ${span}--allow "<why>"`)}>Accept it</Button>
          </Box>
        </Box>
      )
    }
    // every other state is the status line's (statusText): the band adds nothing
    return beneath
  })
}
