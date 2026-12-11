import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { describe, it } from 'node:test'
import {
  collectThinking,
  MAX_THINKING_CHARS,
  MAX_THINKING_ENTRIES,
  ThinkingCollector,
  ThinkingMetaTracker,
} from '../src/core/thinking'
import type { SessionSummary, TranscriptStep } from '../src/core/types'
import { ThinkingTailer } from '../src/watcher/thinking'

const CANARY = 'CANARY_SECRET_999'

describe('ThinkingCollector, ThinkingMetaTracker & ThinkingTailer', () => {
  it('captures full untruncated multiline thinking output and tracks phase progression & durations', () => {
    const collector = new ThinkingCollector()
    collector.setSource('full')
    assert.equal(collector.snapshot().progress.phase, 'idle')

    const longReasoning = Array.from(
      { length: 400 },
      (_, i) => `Paragraph ${i + 1}: checking invariants and edge cases\t[ok]`,
    ).join('\n')
    assert.ok(longReasoning.length > 20_000)

    collector.push({
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-11T12:00:00.000Z',
      content: 'Analyze module',
    })
    assert.equal(collector.snapshot().progress.phase, 'thinking')
    assert.equal(collector.snapshot().progress.currentTurn, 1)

    collector.push({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-11T12:00:02.500Z',
      model: 'gemini-4-neon-high',
      input_tokens: 12_000,
      cache_read_tokens: 8_000,
      output_tokens: 940,
      thinking: `${longReasoning}\x00\x07`,
      tool_calls: [
        { name: 'read_file', args: { Path: '"/repo/src/a.ts"' } },
        { name: 'grep_search', args: { Query: '"foo"' } },
      ],
    })

    const afterPlan = collector.snapshot()
    assert.equal(afterPlan.entries.length, 1)
    assert.equal(afterPlan.entries[0]?.text, longReasoning)
    assert.equal(afterPlan.entries[0]?.charCount, longReasoning.length)
    assert.equal(afterPlan.entries[0]?.durationMs, 2500)
    assert.deepEqual(afterPlan.entries[0]?.actions, ['read_file', 'grep_search'])
    assert.equal(afterPlan.progress.phase, 'tools')
    assert.deepEqual(afterPlan.progress.runningTools, ['read_file', 'grep_search'])

    // First tool completes, second still pending
    collector.push({
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-11T12:00:03.200Z',
      content: 'Created At: 2026-12-11T12:00:02.600Z\nCompleted At: 2026-12-11T12:00:03.100Z\nOK',
    })
    assert.equal(collector.snapshot().progress.phase, 'tools')
    assert.deepEqual(collector.snapshot().progress.runningTools, ['grep_search'])

    // Second tool completes -> model starts thinking again
    collector.push({
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-11T12:00:04.000Z',
      content: 'Created At: 2026-12-11T12:00:02.600Z\nCompleted At: 2026-12-11T12:00:03.900Z\nOK',
    })
    const beforeFinal = collector.snapshot()
    assert.equal(beforeFinal.progress.phase, 'thinking')
    assert.equal(beforeFinal.progress.phaseStartedAt, Date.parse('2026-12-11T12:00:03.900Z'))

    // Final planner response with thinking and no tool calls -> turn done
    collector.push({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-11T12:00:05.400Z',
      model: 'gemini-4-neon-high',
      output_tokens: 420,
      thinking: 'Everything is verified. Ready to answer clearly.',
      tool_calls: [],
    })
    const finalSnap = collector.snapshot()
    assert.equal(finalSnap.entries.length, 2)
    assert.equal(finalSnap.entries[1]?.durationMs, 1500)
    assert.equal(finalSnap.entries[1]?.isFinalAnswer, true)
    assert.equal(finalSnap.progress.phase, 'done')
    assert.equal(finalSnap.progress.totalThinkingSteps, 2)
    assert.equal(finalSnap.progress.totalOutputTokens, 1360)
    assert.equal(finalSnap.progress.totalThinkingMs, 4000)
    assert.equal(finalSnap.progress.source, 'full')
  })

  it('upserts RUNNING -> DONE PLANNER_RESPONSE with the same step_index without duplicating cards', () => {
    const collector = new ThinkingCollector()
    collector.push({
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-11T12:00:00.000Z',
    })
    collector.push({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'RUNNING',
      created_at: '2026-12-11T12:00:01.000Z',
      model: 'gemini-4-neon-high',
      thinking: 'First part of live reasoning...',
    })
    const mid = collector.snapshot()
    assert.equal(mid.entries.length, 1)
    assert.equal(mid.entries[0]?.status, 'run')
    assert.equal(mid.progress.phase, 'thinking')
    assert.equal(mid.progress.activeThinkingId, mid.entries[0]?.id)

    collector.push({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-11T12:00:03.000Z',
      model: 'gemini-4-neon-high',
      output_tokens: 300,
      thinking: 'First part of live reasoning... and the full conclusion.',
      tool_calls: [],
    })
    const done = collector.snapshot()
    assert.equal(done.entries.length, 1)
    assert.equal(done.entries[0]?.status, 'ok')
    assert.equal(done.entries[0]?.text, 'First part of live reasoning... and the full conclusion.')
    assert.equal(done.entries[0]?.durationMs, 3000)
    assert.equal(done.progress.phase, 'done')
    assert.equal(done.progress.activeThinkingId, undefined)
  })

  it('tracks subagent thinking separately and supports non-mutating replay slicing', () => {
    const collector = new ThinkingCollector()
    collector.push({
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-11T12:00:00.000Z',
    })
    collector.push({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-11T12:00:01.000Z',
      thinking: 'Core reasoning 1',
      tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Auditor' } }],
    })
    collector.push(
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-11T12:00:02.000Z',
        thinking: 'Subagent reasoning',
        tool_calls: [],
      },
      { from: 'agents', agentId: 'sub-1', subagentLabel: 'Auditor' },
    )
    collector.push({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-11T12:00:05.000Z',
      thinking: 'Core reasoning 2',
      tool_calls: [],
    })

    const replay = collector.snapshot(Date.parse('2026-12-11T12:00:02.500Z'), true)
    assert.equal(replay.entries.length, 2)
    assert.equal(replay.entries[1]?.from, 'agents')
    assert.equal(replay.entries[1]?.agentName, 'Auditor')
    assert.equal(replay.progress.totalThinkingSteps, 2)

    // Full live snapshot remains intact
    const live = collector.snapshot()
    assert.equal(live.entries.length, 3)
  })

  it('bounds memory (entries & chars), never mutates frozen input, and keeps ThinkingMetaTracker secret-free', () => {
    const frozenStep: TranscriptStep = Object.freeze({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-11T12:00:01.000Z',
      thinking: `${CANARY}\n${'a'.repeat(MAX_THINKING_CHARS + 500)}`,
      truncated_fields: Object.freeze(['thinking']) as unknown as string[],
      tool_calls: Object.freeze([Object.freeze({ name: 'read_file', args: Object.freeze({ Path: CANARY }) })]) as unknown as TranscriptStep['tool_calls'],
    })
    const before = JSON.stringify(frozenStep)
    const snap = collectThinking([frozenStep])
    assert.equal(JSON.stringify(frozenStep), before)
    assert.equal(snap.entries[0]?.isTruncated, true)
    assert.ok((snap.entries[0]?.text.length ?? 0) <= MAX_THINKING_CHARS + 1)
    assert.equal(snap.entries[0]?.charCount, CANARY.length + 1 + MAX_THINKING_CHARS + 500)

    // ThinkingMetaTracker must never store raw thinking text
    const meta = new ThinkingMetaTracker()
    meta.push(frozenStep)
    assert.equal(meta.meta().count, 1)
    assert.ok(!JSON.stringify(meta).includes(CANARY))

    // Cap entries at MAX_THINKING_ENTRIES within strict CPU budget
    const t0 = performance.now()
    const collector = new ThinkingCollector()
    for (let i = 0; i < MAX_THINKING_ENTRIES + 25; i++) {
      collector.push({
        step_index: i,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(1_763_720_000_000 + i * 1000).toISOString(),
        thinking: `Thought step ${i} analyzing file structure and verifying tests.`,
        tool_calls: [],
      })
    }
    const elapsed = performance.now() - t0
    assert.equal(collector.snapshot().entries.length, MAX_THINKING_ENTRIES)
    assert.ok(elapsed < 15, `Collecting ${MAX_THINKING_ENTRIES + 25} thoughts took ${elapsed.toFixed(2)} ms`)
  })

  it('ThinkingTailer prefers transcript_full.jsonl, falls back to compact, and clears memory on detach', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ag-viz-think-'))
    try {
      const compactPath = path.join(tmpDir, 'transcript.jsonl')
      const fullPath = path.join(tmpDir, 'transcript_full.jsonl')
      const fullText = `FULL_REASONING_${'Z'.repeat(5000)}`
      const compactStep: TranscriptStep = {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-11T12:00:01.000Z',
        thinking: fullText.slice(0, 200),
        truncated_fields: ['thinking'],
        tool_calls: [],
      }
      const fullStep: TranscriptStep = {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-11T12:00:01.000Z',
        thinking: fullText,
        tool_calls: [],
      }
      await fs.promises.writeFile(compactPath, `${JSON.stringify(compactStep)}\n`, 'utf8')
      await fs.promises.writeFile(fullPath, `${JSON.stringify(fullStep)}\n`, 'utf8')

      const session: SessionSummary = {
        id: 'sess-1',
        title: 'Test session',
        transcriptPath: compactPath,
        mtimeMs: Date.now(),
        sizeBytes: 300,
        workspaceUris: [],
        status: 'CASCADE_RUN_STATUS_IDLE',
      }

      const tailer = new ThinkingTailer(() => {})
      try {
        await tailer.attach(session, [session])
        const snap = tailer.snapshot()
        assert.equal(snap.progress.source, 'full')
        assert.equal(snap.entries.length, 1)
        assert.equal(snap.entries[0]?.text, fullText)
        assert.equal(snap.entries[0]?.isTruncated, undefined)

        await tailer.detach()
        assert.equal(tailer.isAttached, false)
        assert.equal(tailer.snapshot().entries.length, 0)

        // Fallback to compact when transcript_full.jsonl is absent
        await fs.promises.unlink(fullPath)
        await tailer.attach(session, [session])
        const fallbackSnap = tailer.snapshot()
        assert.equal(fallbackSnap.progress.source, 'compact')
        assert.equal(fallbackSnap.entries[0]?.text, fullText.slice(0, 200))
        assert.equal(fallbackSnap.entries[0]?.isTruncated, true)
      } finally {
        tailer.dispose()
      }
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true })
    }
  })
})
