import { clean, shortModel } from './classify'
import type {
  RawToolCall,
  ThinkingEntry,
  ThinkingMeta,
  ThinkingPhase,
  ThinkingProgress,
  ThinkingSnapshot,
  TranscriptStep,
} from './types'

export const MAX_THINKING_ENTRIES = 80
export const MAX_THINKING_CHARS = 100_000
const METADATA_SCAN_LIMIT = 600
const MAX_REASONABLE_THINK_MS = 3_600_000

export type ThinkingPushOptions = {
  from?: 'core' | 'agents'
  subagentLabel?: string
  agentId?: string
  now?: number
}

type PendingTool = {
  name: string
  startedAt: number
  isBg?: boolean
}

function parseIsoMs(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : fallback
}

function nonNegInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined
}

function parseToolCalls(raw: TranscriptStep['tool_calls']): RawToolCall[] {
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
}

function extractToolNames(calls: readonly RawToolCall[]): string[] {
  const names: string[] = []
  for (const tc of calls) {
    if (!tc || typeof tc !== 'object' || Array.isArray(tc)) continue
    const name = typeof tc.name === 'string' ? clean(tc.name, 48) : ''
    if (name) names.push(name)
  }
  return names
}

function parseGenericMeta(content: string | undefined): {
  createdAt?: number
  completedAt?: number
  startedBgTaskId?: string
  cancelledBgTaskId?: string
} {
  if (typeof content !== 'string' || !content) return {}
  const head = content.slice(0, METADATA_SCAN_LIMIT)
  const lines = head.split('\n').slice(0, 6)
  let createdAt: number | undefined
  let completedAt: number | undefined
  for (const line of lines) {
    if (line.startsWith('Created At:')) {
      const ms = Date.parse(line.slice('Created At:'.length).trim())
      if (Number.isFinite(ms)) createdAt = ms
    } else if (line.startsWith('Completed At:')) {
      const ms = Date.parse(line.slice('Completed At:'.length).trim())
      if (Number.isFinite(ms)) completedAt = ms
    }
  }
  const startedBgTaskId = /Tool is running as a background task with task id:\s*([a-zA-Z0-9_/-]+)/.exec(head)?.[1]
  const cancelledBgTaskId = /Task\s+"([a-zA-Z0-9_/-]+)"\s+cancelled\./.exec(head)?.[1]
  return { createdAt, completedAt, startedBgTaskId, cancelledBgTaskId }
}

function sanitizeThinkingText(raw: string): { text: string; charCount: number; capped: boolean } {
  // Preserve newlines and tabs; strip NUL and other C0 control characters.
  const normalized = raw.replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, '').trim()
  const charCount = normalized.length
  if (charCount <= MAX_THINKING_CHARS) {
    return { text: normalized, charCount, capped: false }
  }
  return {
    text: `${normalized.slice(0, MAX_THINKING_CHARS)}…`,
    charCount,
    capped: true,
  }
}

function countWords(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) return 0
  let words = 0
  let inWord = false
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed.charCodeAt(i)
    const isSpace = ch === 32 || ch === 10 || ch === 9 || ch === 13
    if (isSpace) {
      inWord = false
    } else if (!inWord) {
      inWord = true
      words++
    }
  }
  return words
}

function hasThinkingTruncatedField(step: TranscriptStep): boolean {
  return Array.isArray(step.truncated_fields) && step.truncated_fields.includes('thinking')
}

function computeDuration(startedAt: number | undefined, endedAt: number): number | undefined {
  if (startedAt === undefined || !Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return undefined
  const diff = endedAt - startedAt
  if (diff < 0 || diff > MAX_REASONABLE_THINK_MS) return undefined
  return Math.round(diff)
}

/**
 * Full thinking collector & progress tracker for the dedicated Thinking tab.
 * Kept strictly separate from `Board` / `TranscriptReducer` so map/export state stays privacy-clean.
 */
export class ThinkingCollector {
  private _entries: ThinkingEntry[] = []
  private _entryIndexByOriginStep = new Map<string, string>()
  private _pendingByOrigin = new Map<string, PendingTool[]>()
  private _stepToolByOrigin = new Map<string, PendingTool>()
  private _bgTasks = new Map<string, PendingTool>()
  private _thinkStartByOrigin = new Map<string, number>()
  private _currentTurn = 0
  private _turnActive = false
  private _turnPlannerSteps = 0
  private _phase: ThinkingPhase = 'idle'
  private _phaseStartedAt: number | undefined
  private _activeThinkingId: string | undefined
  private _source: 'full' | 'compact' | 'demo' = 'compact'
  private _seq = 0
  private _revision = 0
  private _sessionIdle = false

  setSource(source: 'full' | 'compact' | 'demo'): void {
    if (this._source !== source) {
      this._source = source
      this._revision += 1
    }
  }

  reset(): void {
    this._entries = []
    this._entryIndexByOriginStep.clear()
    this._pendingByOrigin.clear()
    this._stepToolByOrigin.clear()
    this._bgTasks.clear()
    this._thinkStartByOrigin.clear()
    this._currentTurn = 0
    this._turnActive = false
    this._turnPlannerSteps = 0
    this._phase = 'idle'
    this._phaseStartedAt = undefined
    this._activeThinkingId = undefined
    this._seq = 0
    this._sessionIdle = false
    this._revision += 1
  }

  private nextId(): string {
    this._seq += 1
    return `think-${this._seq}`
  }

  private originKey(opts: ThinkingPushOptions): string {
    return opts.from === 'agents' ? `agent:${opts.agentId ?? 'sub'}` : 'core'
  }

  private clearStepKeysForOrigin(origin: string): void {
    const prefix = `${origin}:step:`
    for (const k of this._stepToolByOrigin.keys()) {
      if (k.startsWith(prefix)) this._stepToolByOrigin.delete(k)
    }
  }

  private activeCoreTools(): string[] {
    const names: string[] = []
    const seen = new Set<PendingTool>()
    for (const [k, tool] of this._stepToolByOrigin) {
      if (k.startsWith('core:step:') && !tool.isBg) {
        seen.add(tool)
        names.push(tool.name)
      }
    }
    const queue = this._pendingByOrigin.get('core')
    if (queue) {
      for (const tool of queue) {
        if (!tool.isBg && !seen.has(tool)) {
          names.push(tool.name)
        }
      }
    }
    return names
  }

  setSessionIdle(idle: boolean, idleAtMs?: number): boolean {
    const prevIdle = this._sessionIdle
    this._sessionIdle = idle
    if (!idle) return false

    let changed = false
    const settledEntries = this._entries.map(e => {
      if (e.status === 'run') {
        changed = true
        const endedAt = idleAtMs !== undefined ? Math.max(e.at, idleAtMs) : e.at
        const durationMs = e.durationMs ?? computeDuration(e.startedAt, endedAt)
        return { ...e, status: 'ok' as const, ...(durationMs !== undefined ? { durationMs } : {}) }
      }
      return e
    })
    if (changed) this._entries = settledEntries

    const nextPhase: ThinkingPhase = this._currentTurn > 0 || this._entries.length > 0 ? 'done' : 'idle'
    if (
      this._phase !== nextPhase ||
      this._turnActive ||
      this._activeThinkingId !== undefined ||
      this._pendingByOrigin.size > 0 ||
      this._stepToolByOrigin.size > 0
    ) {
      this._phase = nextPhase
      this._turnActive = false
      this._activeThinkingId = undefined
      this._pendingByOrigin.clear()
      this._stepToolByOrigin.clear()
      this._bgTasks.clear()
      changed = true
    }

    if (changed || prevIdle !== idle) {
      this._revision += 1
    }
    return changed
  }

  push(step: TranscriptStep, opts: ThinkingPushOptions = {}): void {
    if (!step || typeof step !== 'object') return
    const origin = this.originKey(opts)
    const isSubagent = opts.from === 'agents'
    const fallbackNow = opts.now ?? Date.now()
    const stepTime = parseIsoMs(step.created_at, fallbackNow)
    const stepType = step.type ?? ''
    const stepStatus = step.status ?? ''
    const stepIdx =
      typeof step.step_index === 'number' && Number.isFinite(step.step_index) && step.step_index >= 0
        ? Math.round(step.step_index)
        : undefined

    if (stepType === 'USER_INPUT') {
      if (!isSubagent) {
        this._currentTurn += 1
        this._turnActive = true
        this._turnPlannerSteps = 0
        this._pendingByOrigin.set('core', [])
        this.clearStepKeysForOrigin('core')
        this._thinkStartByOrigin.set('core', stepTime)
        this._activeThinkingId = undefined
        this._phase = this._sessionIdle ? 'done' : 'thinking'
        this._phaseStartedAt = stepTime
        this._revision += 1
      }
      return
    }

    if (stepType === 'ERROR_MESSAGE') {
      if (!isSubagent && this._turnActive) {
        this._phase = 'done'
        this._turnActive = false
        this._activeThinkingId = undefined
        this._revision += 1
      }
      return
    }

    if (stepType === 'SYSTEM_MESSAGE') {
      const head = typeof step.content === 'string' ? step.content.slice(0, METADATA_SCAN_LIMIT) : ''
      const senderTaskId = /sender=([a-zA-Z0-9_/-]+)/.exec(head)?.[1]
      if (senderTaskId && this._bgTasks.has(senderTaskId)) {
        this._bgTasks.delete(senderTaskId)
        this._revision += 1
      }
      return
    }

    if (stepType === 'PLANNER_RESPONSE') {
      const calls = parseToolCalls(step.tool_calls)
      const actions = extractToolNames(calls)
      const isRunningStep = stepStatus === 'RUNNING'
      const isErrStep = stepStatus === 'ERROR' || (typeof step.error === 'string' && step.error.trim() !== '')
      const rawModel = typeof step.model === 'string' && step.model.trim() !== '' ? clean(step.model, 80) : undefined
      const modelShort = rawModel ? shortModel(rawModel) : undefined
      const outTok = nonNegInt(step.output_tokens)
      const inTok = nonNegInt(step.input_tokens)
      const cacheTok = nonNegInt(step.cache_read_tokens)

      const stepKey = stepIdx !== undefined ? `${origin}:step:${stepIdx}` : undefined
      const existingId = stepKey !== undefined ? this._entryIndexByOriginStep.get(stepKey) : undefined

      if (!isSubagent && existingId === undefined) {
        this._turnPlannerSteps += 1
      }

      const rawThinking = typeof step.thinking === 'string' ? step.thinking : ''
      const sanitized = rawThinking ? sanitizeThinkingText(rawThinking) : { text: '', charCount: 0, capped: false }
      const hasThinking = sanitized.text.length > 0

      if (hasThinking || isRunningStep) {
        const startedAt = this._thinkStartByOrigin.get(origin)
        const durationMs = !isRunningStep ? computeDuration(startedAt, stepTime) : undefined
        const status: ThinkingEntry['status'] = isErrStep ? 'err' : isRunningStep ? 'run' : 'ok'
        const isFinalAnswer = !isSubagent && calls.length === 0 && stepStatus === 'DONE'
        const isTruncated = hasThinkingTruncatedField(step) || sanitized.capped
        const subName = isSubagent && opts.subagentLabel ? clean(opts.subagentLabel, 40) : undefined

        if (existingId !== undefined) {
          const idx = this._entries.findIndex(e => e.id === existingId)
          if (idx >= 0) {
            const prev = this._entries[idx]!
            const updated: ThinkingEntry = {
              ...prev,
              at: stepTime,
              status,
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(rawModel ? { model: rawModel, shortModel: modelShort } : {}),
              ...(hasThinking ? { text: sanitized.text, charCount: sanitized.charCount, wordCount: countWords(sanitized.text) } : {}),
              ...(outTok !== undefined ? { outputTokens: outTok } : {}),
              ...(inTok !== undefined ? { inputTokens: inTok } : {}),
              ...(cacheTok !== undefined ? { cacheReadTokens: cacheTok } : {}),
              actions,
              ...(isFinalAnswer ? { isFinalAnswer: true } : {}),
              ...(isTruncated ? { isTruncated: true } : {}),
            }
            this._entries = [...this._entries.slice(0, idx), updated, ...this._entries.slice(idx + 1)]
            if (!isSubagent) {
              this._activeThinkingId = isRunningStep ? updated.id : undefined
            }
          }
        } else {
          const id = this.nextId()
          const entry: ThinkingEntry = {
            id,
            turnNumber: this._currentTurn,
            ...(stepIdx !== undefined ? { stepIdx } : {}),
            at: stepTime,
            ...(startedAt !== undefined ? { startedAt } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            status,
            ...(rawModel ? { model: rawModel, shortModel: modelShort } : {}),
            from: isSubagent ? 'agents' : 'core',
            ...(opts.agentId ? { agentId: opts.agentId } : {}),
            ...(subName ? { agentName: subName } : {}),
            text: sanitized.text,
            charCount: sanitized.charCount,
            wordCount: countWords(sanitized.text),
            ...(outTok !== undefined ? { outputTokens: outTok } : {}),
            ...(inTok !== undefined ? { inputTokens: inTok } : {}),
            ...(cacheTok !== undefined ? { cacheReadTokens: cacheTok } : {}),
            actions,
            ...(isFinalAnswer ? { isFinalAnswer: true } : {}),
            ...(isTruncated ? { isTruncated: true } : {}),
          }
          this._entries = [...this._entries, entry].slice(-MAX_THINKING_ENTRIES)
          if (stepKey !== undefined) {
            this._entryIndexByOriginStep.set(stepKey, id)
          }
          if (!isSubagent) {
            this._activeThinkingId = isRunningStep ? id : undefined
          }
        }
      }

      if (isRunningStep) {
        if (!isSubagent && !this._sessionIdle) {
          this._phase = 'thinking'
          if (this._phaseStartedAt === undefined) this._phaseStartedAt = stepTime
        }
        this._revision += 1
        return
      }

      if (calls.length === 0) {
        if (!isSubagent && stepStatus === 'DONE') {
          this._turnActive = false
          this._pendingByOrigin.set('core', [])
          this.clearStepKeysForOrigin('core')
          this._activeThinkingId = undefined
          this._phase = 'done'
          this._phaseStartedAt = stepTime
        }
        this._revision += 1
        return
      }

      const queue = this._pendingByOrigin.get(origin) ?? []
      for (const name of actions) {
        queue.push({ name, startedAt: stepTime })
      }
      this._pendingByOrigin.set(origin, queue)
      if (!isSubagent && !this._sessionIdle) {
        this._turnActive = true
        this._activeThinkingId = undefined
        this._phase = 'tools'
        this._phaseStartedAt = stepTime
      }
      this._revision += 1
      return
    }

    if (stepType === 'GENERIC') {
      const meta = parseGenericMeta(step.content)
      if (meta.cancelledBgTaskId && this._bgTasks.has(meta.cancelledBgTaskId)) {
        this._bgTasks.delete(meta.cancelledBgTaskId)
      }

      const stepKey = stepIdx !== undefined ? `${origin}:step:${stepIdx}` : undefined
      let target = stepKey ? this._stepToolByOrigin.get(stepKey) : undefined
      if (target === undefined) {
        const queue = this._pendingByOrigin.get(origin)
        target = queue?.shift()
        if (target !== undefined && stepKey !== undefined) {
          this._stepToolByOrigin.set(stepKey, target)
        }
      }
      if (target === undefined) return

      const isErr = stepStatus === 'ERROR' || (typeof step.error === 'string' && step.error.trim() !== '')
      const isRunning = stepStatus === 'RUNNING' && !isErr

      if (isRunning) {
        if (meta.startedBgTaskId) {
          target.isBg = true
          this._bgTasks.set(meta.startedBgTaskId, target)
        }
        if (!isSubagent && !this._sessionIdle) {
          this._phase = this.activeCoreTools().length > 0 ? 'tools' : 'thinking'
          this._revision += 1
        }
        return
      }

      if (stepKey !== undefined) {
        this._stepToolByOrigin.delete(stepKey)
      }

      const endedAt = meta.completedAt ?? Math.max(target.startedAt, stepTime)
      const prevThinkStart = this._thinkStartByOrigin.get(origin)
      this._thinkStartByOrigin.set(origin, prevThinkStart !== undefined ? Math.max(prevThinkStart, endedAt) : endedAt)

      if (!isSubagent && this._turnActive && !this._sessionIdle) {
        const remainingTools = this.activeCoreTools()
        if (remainingTools.length === 0) {
          this._phase = 'thinking'
          this._phaseStartedAt = endedAt
        } else {
          this._phase = 'tools'
        }
        this._revision += 1
      }
    }
  }

  private buildProgress(entries: readonly ThinkingEntry[], isReplay: boolean): ThinkingProgress {
    let totalChars = 0
    let turnChars = 0
    let totalWords = 0
    let totalOutputTokens = 0
    let totalThinkingMs = 0
    let turnThinkingMs = 0
    let turnThinkingSteps = 0
    let hasTruncated = false

    const effectiveTurn = isReplay
      ? entries.reduce((max, e) => Math.max(max, e.turnNumber), 0)
      : this._currentTurn

    for (const e of entries) {
      totalChars += e.charCount
      totalWords += e.wordCount
      if (e.outputTokens !== undefined) totalOutputTokens += e.outputTokens
      if (e.durationMs !== undefined) totalThinkingMs += e.durationMs
      if (e.isTruncated) hasTruncated = true
      if (e.turnNumber === effectiveTurn) {
        turnThinkingSteps += 1
        turnChars += e.charCount
        if (e.durationMs !== undefined) turnThinkingMs += e.durationMs
      }
    }

    const runningTools = isReplay ? [] : this.activeCoreTools()
    let phase: ThinkingPhase = isReplay ? (entries.length > 0 ? 'done' : 'idle') : this._phase
    if (!isReplay && phase === 'tools' && runningTools.length === 0) {
      phase = this._turnActive && !this._sessionIdle ? 'thinking' : entries.length > 0 ? 'done' : 'idle'
    }

    return {
      phase,
      ...(!isReplay && this._phaseStartedAt !== undefined ? { phaseStartedAt: this._phaseStartedAt } : {}),
      currentTurn: effectiveTurn,
      totalTurns: isReplay ? effectiveTurn : this._currentTurn,
      turnThinkingSteps,
      turnPlannerSteps: isReplay ? turnThinkingSteps : Math.max(this._turnPlannerSteps, turnThinkingSteps),
      totalThinkingSteps: entries.length,
      totalChars,
      turnChars,
      totalWords,
      totalOutputTokens,
      totalThinkingMs,
      turnThinkingMs,
      runningTools,
      ...(!isReplay && this._activeThinkingId !== undefined ? { activeThinkingId: this._activeThinkingId } : {}),
      source: this._source,
      hasTruncated,
    }
  }

  snapshot(replayUpToMs?: number, isReplay = false): ThinkingSnapshot {
    if (isReplay && replayUpToMs !== undefined && Number.isFinite(replayUpToMs)) {
      const sliced = this._entries.filter(e => e.at <= replayUpToMs).map(e => ({ ...e, actions: [...e.actions] }))
      return {
        entries: sliced,
        progress: this.buildProgress(sliced, true),
        revision: this._revision,
      }
    }
    const entries = this._entries.map(e => ({ ...e, actions: [...e.actions] }))
    return {
      entries,
      progress: this.buildProgress(entries, false),
      revision: this._revision,
    }
  }

  meta(): ThinkingMeta {
    return {
      count: this._entries.length,
      isThinking: this._phase === 'thinking',
      phase: this._phase,
    }
  }
}

/**
 * Zero-content metadata tracker used by TranscriptTailer while the user is on the Map tab.
 * Never retains any text from `step.thinking` (Principle 2 compliant).
 */
export class ThinkingMetaTracker {
  private _seenSteps = new Set<string>()
  private _count = 0
  private _pendingTools = 0
  private _stepTools = new Set<string>()
  private _turnActive = false
  private _sessionIdle = false
  private _phase: ThinkingPhase = 'idle'

  reset(): void {
    this._seenSteps.clear()
    this._count = 0
    this._pendingTools = 0
    this._stepTools.clear()
    this._turnActive = false
    this._sessionIdle = false
    this._phase = 'idle'
  }

  setSessionIdle(idle: boolean): void {
    this._sessionIdle = idle
    if (idle) {
      this._turnActive = false
      this._pendingTools = 0
      this._stepTools.clear()
      this._phase = this._count > 0 ? 'done' : 'idle'
    }
  }

  push(step: TranscriptStep, opts: Pick<ThinkingPushOptions, 'from' | 'agentId'> = {}): void {
    if (!step || typeof step !== 'object') return
    const isSubagent = opts.from === 'agents'
    const origin = isSubagent ? `agent:${opts.agentId ?? 'sub'}` : 'core'
    const stepType = step.type ?? ''
    const stepStatus = step.status ?? ''
    const stepIdx =
      typeof step.step_index === 'number' && Number.isFinite(step.step_index) && step.step_index >= 0
        ? Math.round(step.step_index)
        : undefined

    if (stepType === 'USER_INPUT' && !isSubagent) {
      this._turnActive = true
      this._pendingTools = 0
      this._stepTools.clear()
      this._phase = this._sessionIdle ? 'done' : 'thinking'
      return
    }

    if (stepType === 'ERROR_MESSAGE' && !isSubagent) {
      this._turnActive = false
      this._phase = 'done'
      return
    }

    if (stepType === 'PLANNER_RESPONSE') {
      const hasThinking = typeof step.thinking === 'string' && step.thinking.trim().length > 0
      if (hasThinking) {
        const key = stepIdx !== undefined ? `${origin}:${stepIdx}` : `${origin}:anon:${this._count}`
        if (!this._seenSteps.has(key)) {
          this._seenSteps.add(key)
          if (this._seenSteps.size > 200) {
            const first = this._seenSteps.values().next().value
            if (first !== undefined) this._seenSteps.delete(first)
          }
          this._count = Math.min(MAX_THINKING_ENTRIES, this._count + 1)
        }
      }
      if (!isSubagent) {
        const calls = parseToolCalls(step.tool_calls)
        if (stepStatus === 'RUNNING') {
          this._phase = this._sessionIdle ? 'done' : 'thinking'
        } else if (calls.length === 0 && stepStatus === 'DONE') {
          this._turnActive = false
          this._pendingTools = 0
          this._stepTools.clear()
          this._phase = 'done'
        } else if (calls.length > 0) {
          this._turnActive = true
          this._pendingTools += calls.length
          this._phase = this._sessionIdle ? 'done' : 'tools'
        }
      }
      return
    }

    if (stepType === 'GENERIC' && !isSubagent) {
      const isErr = stepStatus === 'ERROR' || (typeof step.error === 'string' && step.error.trim() !== '')
      const isRunning = stepStatus === 'RUNNING' && !isErr
      const key = stepIdx !== undefined ? `s:${stepIdx}` : undefined
      if (isRunning) {
        if (key && !this._stepTools.has(key)) {
          this._stepTools.add(key)
          if (this._pendingTools > 0) this._pendingTools -= 1
        }
        if (!this._sessionIdle) this._phase = 'tools'
      } else {
        if (key && this._stepTools.has(key)) {
          this._stepTools.delete(key)
        } else if (this._pendingTools > 0) {
          this._pendingTools -= 1
        }
        if (this._turnActive && !this._sessionIdle) {
          this._phase = this._pendingTools === 0 && this._stepTools.size === 0 ? 'thinking' : 'tools'
        }
      }
    }
  }

  meta(): ThinkingMeta {
    return {
      count: this._count,
      isThinking: this._phase === 'thinking',
      phase: this._phase,
    }
  }
}

export function collectThinking(
  steps: readonly TranscriptStep[],
  opts: ThinkingPushOptions & { source?: 'full' | 'compact' | 'demo'; idle?: boolean } = {},
): ThinkingSnapshot {
  const collector = new ThinkingCollector()
  if (opts.source) collector.setSource(opts.source)
  for (const step of steps) {
    collector.push(step, opts)
  }
  if (opts.idle) collector.setSessionIdle(true)
  return collector.snapshot()
}
