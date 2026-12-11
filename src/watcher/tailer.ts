import fs from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { TranscriptReducer } from '../core/reducer'
import type { Setup } from '../core/setup'
import { ThinkingMetaTracker } from '../core/thinking'
import type { Board, SessionSummary, ThinkingMeta, TranscriptStep } from '../core/types'
import { childSessionsOf } from './discovery'

const CHUNK_BYTES = 64 * 1024
const MAX_INITIAL_TAIL_BYTES = 4 * 1024 * 1024
const MAX_LINE_BYTES = 2 * 1024 * 1024

type TailState = {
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

export class TranscriptTailer {
  private _reducer: TranscriptReducer
  private _thinkingMeta = new ThinkingMetaTracker()
  private _primary: TailState | null = null
  private _children = new Map<string, TailState>()
  private _pollTimer: NodeJS.Timeout | null = null
  private _queue: Promise<void> = Promise.resolve()
  private _pollQueued = false
  private _disposed = false
  private _generation = 0
  private _onUpdate: (board: Board) => void
  private _activeSessionId: string | undefined
  private _sessionIdle = false
  private _sessionMtimeMs = 0

  constructor(setup: Setup, onUpdate: (board: Board) => void) {
    this._reducer = new TranscriptReducer(setup)
    this._onUpdate = onUpdate
  }

  get activeSessionId(): string | undefined {
    return this._activeSessionId
  }

  board(): Board {
    return this._reducer.board()
  }

  thinkingMeta(): ThinkingMeta {
    return this._thinkingMeta.meta()
  }

  updateSetup(setup: Setup, silent = false): void {
    this._reducer.updateSetup(setup)
    if (!silent && !this._disposed) {
      this._onUpdate(this._reducer.board())
    }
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
      // Never allow poll errors to surface as unhandled rejections
    })
  }

  /**
   * Re-reads the currently attached transcript and child transcripts from byte 0
   * (used when switching into `debug` mode so recent historical entries receive previews).
   */
  async reload(): Promise<void> {
    if (this._disposed) return
    await this.enqueue(() => this.doReload())
  }

  private async doReload(): Promise<void> {
    if (this._disposed) return
    const gen = ++this._generation
    this._reducer.reset()
    this._thinkingMeta.reset()
    if (this._primary) {
      this._primary.offset = 0
      this._primary.remainder = ''
      this._primary.decoder = new StringDecoder('utf8')
      this._primary.skipPartialFirstLine = false
    }
    for (const child of this._children.values()) {
      child.offset = 0
      child.remainder = ''
      child.decoder = new StringDecoder('utf8')
      child.skipPartialFirstLine = false
    }
    if (!this._primary) {
      if (!this._disposed && gen === this._generation) {
        this._onUpdate(this._reducer.board())
      }
      return
    }
    const changed = await this.doPollOnce(gen)
    if (!changed && !this._disposed && gen === this._generation) {
      // Empty/truncated/unreadable file after reset still needs a UI update so stale entries clear
      this._onUpdate(this._reducer.board())
    }
  }

  async attach(session: SessionSummary | undefined, allSessions: readonly SessionSummary[]): Promise<void> {
    if (this._disposed) return
    await this.enqueue(() => this.doAttach(session, allSessions))
  }

  private async doAttach(session: SessionSummary | undefined, allSessions: readonly SessionSummary[]): Promise<void> {
    if (this._disposed) return
    if (!session && !this._primary && this._activeSessionId === undefined) return
    const nextIdle = Boolean(session && session.status === 'CASCADE_RUN_STATUS_IDLE' && !session.notFullyIdle)
    this._sessionIdle = nextIdle
    this._sessionMtimeMs = session?.mtimeMs ?? 0
    this._thinkingMeta.setSessionIdle(nextIdle)

    if (session && session.id === this._activeSessionId && this._primary?.path === session.transcriptPath) {
      const gen = this._generation
      await this.syncChildren(session, allSessions)
      if (this._disposed || gen !== this._generation) return
      if (this._sessionIdle && this._reducer.settleAllRunning(this._sessionMtimeMs)) {
        this._onUpdate(this._reducer.board())
      }
      return
    }

    const gen = ++this._generation
    this.stopWatchers()
    this._reducer.reset()
    this._thinkingMeta.reset()
    this._thinkingMeta.setSessionIdle(nextIdle)
    this._activeSessionId = session?.id

    if (!session) {
      if (!this._disposed && gen === this._generation) {
        this._onUpdate(this._reducer.board())
      }
      return
    }

    this._primary = {
      path: session.transcriptPath,
      offset: 0,
      remainder: '',
      decoder: new StringDecoder('utf8'),
      skipPartialFirstLine: false,
      from: 'core',
    }
    this.watchFile(this._primary)
    await this.syncChildren(session, allSessions)
    if (this._disposed || gen !== this._generation) return
    await this.doPollOnce(gen)

    if (!this._disposed && gen === this._generation && this._sessionIdle && this._reducer.settleAllRunning(this._sessionMtimeMs)) {
      this._onUpdate(this._reducer.board())
    }

    if (!this._disposed && gen === this._generation) {
      this._pollTimer = setInterval(() => {
        this.schedulePoll()
      }, 400)
    }
  }

  async syncChildren(session: SessionSummary, allSessions: readonly SessionSummary[]): Promise<void> {
    const children = childSessionsOf(allSessions, session.id)
    for (const child of children) {
      if (this._children.has(child.id)) continue
      const state: TailState = {
        path: child.transcriptPath,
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

  private watchFile(state: TailState): void {
    try {
      state.watcher = fs.watch(state.path, () => {
        this.schedulePoll()
      })
      state.watcher.on('error', () => {
        // Fallback polling continues safely
      })
    } catch {
      // Fallback polling handles environments where fs.watch cannot attach
    }
  }

  async pollOnce(): Promise<void> {
    if (this._disposed) return
    await this.enqueue(async () => {
      await this.doPollOnce(this._generation)
    })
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
      this._reducer.settleAllRunning(this._sessionMtimeMs)
      this._thinkingMeta.setSessionIdle(true)
    }
    if (changed && !this._disposed && gen === this._generation) {
      this._onUpdate(this._reducer.board())
    }
    return changed
  }

  private async readDelta(state: TailState, gen: number): Promise<boolean> {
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
        this._reducer.reset()
        this._thinkingMeta.reset()
        this._thinkingMeta.setSessionIdle(this._sessionIdle)
        for (const child of this._children.values()) {
          child.offset = 0
          child.remainder = ''
          child.decoder = new StringDecoder('utf8')
          child.skipPartialFirstLine = false
        }
      }
    }

    // Cap initial backfill on huge transcripts to avoid OOM in the Extension Host.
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
          // Drop oversized unterminated line to bound memory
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
            this._reducer.push(step, {
              from: state.from,
              agentId: state.agentId,
              subagentLabel: state.subagentLabel,
            })
            this._thinkingMeta.push(step, {
              from: state.from,
              agentId: state.agentId,
            })
            parsedAny = true
          } catch {
            // Ignore partial or malformed lines safely
          }
        }
      }
    } catch {
      // Handle TOCTOU unlink/rotation gracefully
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
  }
}
