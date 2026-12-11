import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { ThinkingCollector } from '../core/thinking'
import type { SessionSummary, ThinkingMeta, ThinkingSnapshot, TranscriptStep } from '../core/types'
import { childSessionsOf } from './discovery'

const CHUNK_BYTES = 64 * 1024
const MAX_INITIAL_TAIL_BYTES = 8 * 1024 * 1024
const MAX_LINE_BYTES = 4 * 1024 * 1024

type ThinkingTailState = {
  path: string
  offset: number
  remainder: string
  decoder: StringDecoder
  skipPartialFirstLine: boolean
  watcher?: fs.FSWatcher
  from: 'core' | 'agents'
  agentId?: string
  subagentLabel?: string
}

async function resolveBestTranscriptPath(transcriptPath: string): Promise<{ filePath: string; source: 'full' | 'compact' }> {
  const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl')
  try {
    const st = await fs.promises.stat(fullPath)
    if (st.isFile() && st.size > 0) {
      return { filePath: fullPath, source: 'full' }
    }
  } catch {
    // Fall back to compact transcript.jsonl when transcript_full.jsonl is not present
  }
  return { filePath: transcriptPath, source: 'compact' }
}

/**
 * Strictly read-only tailer for full thinking output (`transcript_full.jsonl` with fallback to `transcript.jsonl`).
 * Attached lazily only when the Thinking tab is active, and detached/purged when inactive.
 */
export class ThinkingTailer {
  private _collector = new ThinkingCollector()
  private _primary: ThinkingTailState | null = null
  private _children = new Map<string, ThinkingTailState>()
  private _pollTimer: NodeJS.Timeout | null = null
  private _queue: Promise<void> = Promise.resolve()
  private _pollQueued = false
  private _disposed = false
  private _generation = 0
  private _onUpdate: (snap: ThinkingSnapshot) => void
  private _activeSessionId: string | undefined
  private _sessionIdle = false
  private _sessionMtimeMs = 0

  constructor(onUpdate: (snap: ThinkingSnapshot) => void) {
    this._onUpdate = onUpdate
  }

  get activeSessionId(): string | undefined {
    return this._activeSessionId
  }

  get isAttached(): boolean {
    return this._primary !== null
  }

  snapshot(replayUpToMs?: number, isReplay = false): ThinkingSnapshot {
    return this._collector.snapshot(replayUpToMs, isReplay)
  }

  meta(): ThinkingMeta {
    return this._collector.meta()
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const run = this._queue.then(fn, fn)
    this._queue = run.catch(() => {})
    return run
  }

  private schedulePoll(): void {
    if (this._disposed || this._pollQueued) return
    this._pollQueued = true
    void this.enqueue(async () => {
      this._pollQueued = false
      await this.doPollOnce(this._generation)
    }).catch(() => {
      // Ignore transient poll errors
    })
  }

  async attach(session: SessionSummary | undefined, allSessions: readonly SessionSummary[]): Promise<void> {
    if (this._disposed) return
    await this.enqueue(() => this.doAttach(session, allSessions))
  }

  async detach(): Promise<void> {
    if (this._disposed) return
    await this.enqueue(async () => {
      this._generation += 1
      this.stopWatchers()
      this._collector.reset()
      this._activeSessionId = undefined
      this._sessionIdle = false
      this._sessionMtimeMs = 0
    })
  }

  private async doAttach(session: SessionSummary | undefined, allSessions: readonly SessionSummary[]): Promise<void> {
    if (this._disposed) return
    if (!session && !this._primary && this._activeSessionId === undefined) return
    const nextIdle = Boolean(session && session.status === 'CASCADE_RUN_STATUS_IDLE' && !session.notFullyIdle)
    this._sessionIdle = nextIdle
    this._sessionMtimeMs = session?.mtimeMs ?? 0

    if (session && session.id === this._activeSessionId && this._primary) {
      const gen = this._generation
      const resolved = await resolveBestTranscriptPath(session.transcriptPath)
      if (this._disposed || gen !== this._generation) return
      if (resolved.filePath === this._primary.path) {
        await this.syncChildren(session, allSessions)
        if (this._disposed || gen !== this._generation) return
        if (this._collector.setSessionIdle(this._sessionIdle, this._sessionMtimeMs)) {
          this._onUpdate(this._collector.snapshot())
        }
        return
      }
      // Upgraded from compact -> full transcript once transcript_full.jsonl appeared; reattach below
    }

    const gen = ++this._generation
    this.stopWatchers()
    this._collector.reset()
    this._activeSessionId = session?.id

    if (!session) {
      if (!this._disposed && gen === this._generation) {
        this._onUpdate(this._collector.snapshot())
      }
      return
    }

    const resolved = await resolveBestTranscriptPath(session.transcriptPath)
    if (this._disposed || gen !== this._generation) return
    this._collector.setSource(resolved.source)

    this._primary = {
      path: resolved.filePath,
      offset: 0,
      remainder: '',
      decoder: new StringDecoder('utf8'),
      skipPartialFirstLine: false,
      from: 'core',
    }
    this.watchFile(this._primary)
    await this.syncChildren(session, allSessions)
    if (this._disposed || gen !== this._generation) return
    const changed = await this.doPollOnce(gen)
    if (this._disposed || gen !== this._generation) return

    const settled = this._collector.setSessionIdle(this._sessionIdle, this._sessionMtimeMs)
    if (settled || !changed) {
      this._onUpdate(this._collector.snapshot())
    }

    if (!this._disposed && gen === this._generation) {
      this._pollTimer = setInterval(() => {
        this.schedulePoll()
      }, 400)
    }
  }

  private async syncChildren(session: SessionSummary, allSessions: readonly SessionSummary[]): Promise<void> {
    const children = childSessionsOf(allSessions, session.id)
    for (const child of children) {
      if (this._children.has(child.id)) continue
      const resolved = await resolveBestTranscriptPath(child.transcriptPath)
      if (this._disposed) return
      const state: ThinkingTailState = {
        path: resolved.filePath,
        offset: 0,
        remainder: '',
        decoder: new StringDecoder('utf8'),
        skipPartialFirstLine: false,
        from: 'agents',
        agentId: child.id,
        subagentLabel: child.title !== child.id.slice(0, 8) ? child.title : undefined,
      }
      this._children.set(child.id, state)
      this.watchFile(state)
    }
  }

  private watchFile(state: ThinkingTailState): void {
    try {
      state.watcher = fs.watch(state.path, () => {
        this.schedulePoll()
      })
      state.watcher.on('error', () => {
        // Polling fallback continues safely
      })
    } catch {
      // Polling fallback handles environments where fs.watch cannot attach
    }
  }

  private async doPollOnce(gen: number): Promise<boolean> {
    if (this._disposed || gen !== this._generation) return false
    let changed = false
    if (this._primary) {
      if (await this.readDelta(this._primary, gen)) changed = true
    }
    if (this._disposed || gen !== this._generation) return false
    for (const child of this._children.values()) {
      if (await this.readDelta(child, gen)) changed = true
      if (this._disposed || gen !== this._generation) return false
    }
    if (changed && this._sessionIdle) {
      this._collector.setSessionIdle(true, this._sessionMtimeMs)
    }
    if (changed && !this._disposed && gen === this._generation) {
      this._onUpdate(this._collector.snapshot())
    }
    return changed
  }

  private async readDelta(state: ThinkingTailState, gen: number): Promise<boolean> {
    let st: fs.Stats
    try {
      st = await fs.promises.stat(state.path)
      if (!st.isFile()) return false
    } catch {
      return false
    }
    if (this._disposed || gen !== this._generation) return false

    if (st.size < state.offset) {
      state.offset = 0
      state.remainder = ''
      state.decoder = new StringDecoder('utf8')
      state.skipPartialFirstLine = false
      if (state.from === 'core') {
        this._collector.reset()
        for (const child of this._children.values()) {
          child.offset = 0
          child.remainder = ''
          child.decoder = new StringDecoder('utf8')
          child.skipPartialFirstLine = false
        }
      }
    }

    if (state.offset === 0 && st.size > MAX_INITIAL_TAIL_BYTES) {
      state.offset = st.size - MAX_INITIAL_TAIL_BYTES
      state.skipPartialFirstLine = true
    }

    if (st.size === state.offset) return false

    let handle: fs.promises.FileHandle | undefined
    let parsedAny = false
    try {
      handle = await fs.promises.open(state.path, 'r')
      const chunkBuf = Buffer.allocUnsafe(CHUNK_BYTES)
      while (state.offset < st.size) {
        if (this._disposed || gen !== this._generation) break
        const remaining = st.size - state.offset
        const length = Math.min(CHUNK_BYTES, remaining)
        const { bytesRead } = await handle.read(chunkBuf, 0, length, state.offset)
        if (bytesRead <= 0 || this._disposed || gen !== this._generation) break
        state.offset += bytesRead

        const text = state.decoder.write(chunkBuf.subarray(0, bytesRead))
        if (!text) continue

        if (state.remainder.length + text.length > MAX_LINE_BYTES && !text.includes('\n')) {
          state.remainder = ''
          state.skipPartialFirstLine = true
          continue
        }

        const combined = state.remainder + text
        const lines = combined.split('\n')
        const tail = lines.pop() ?? ''
        if (tail.length > MAX_LINE_BYTES) {
          state.remainder = ''
          state.skipPartialFirstLine = true
        } else {
          state.remainder = tail
        }

        for (const line of lines) {
          if (state.skipPartialFirstLine) {
            state.skipPartialFirstLine = false
            continue
          }
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const step = JSON.parse(trimmed) as TranscriptStep
            this._collector.push(step, {
              from: state.from,
              agentId: state.agentId,
              subagentLabel: state.subagentLabel,
            })
            parsedAny = true
          } catch {
            // Ignore partial or malformed JSONL lines safely
          }
        }
      }
    } catch {
      return parsedAny
    } finally {
      if (handle) {
        await handle.close().catch(() => {})
      }
    }

    return parsedAny
  }

  private stopWatchers(): void {
    if (this._pollTimer) {
      clearInterval(this._pollTimer)
      this._pollTimer = null
    }
    if (this._primary?.watcher) {
      this._primary.watcher.close()
    }
    this._primary = null
    for (const child of this._children.values()) {
      child.watcher?.close()
    }
    this._children.clear()
  }

  dispose(): void {
    this._disposed = true
    this._generation += 1
    this.stopWatchers()
    this._collector.reset()
  }
}
