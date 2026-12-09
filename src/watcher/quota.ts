import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mergeQuotaSnapshots, parseQuotaFromAgyUsageJson, parseQuotaFromStateSync } from '../core/quota'
import type { QuotaSnapshot } from '../core/types'

const quotaCache = new Map<string, { mtimeMs: number; sizeKey: string; snapshot: QuotaSnapshot | undefined }>()

const CLI_REFRESH_TTL_MS = 60_000
const CLI_FORCE_MIN_INTERVAL_MS = 15_000
const CLI_ERROR_BACKOFF_MS = 120_000
const CLI_TIMEOUT_MS = 12_000
const CLI_MAX_BUFFER_BYTES = 512 * 1024

let cachedCliSnapshot: QuotaSnapshot | undefined
let lastCliAttemptMs = 0
let cliInFlight: Promise<QuotaSnapshot | undefined> | null = null
const pendingCliListeners = new Set<() => void>()

function isUncPath(p: string): boolean {
  return /^[\\/]{2}/.test(p)
}

/**
 * Returns candidate paths to Antigravity IDE's read-only `state.vscdb`,
 * prioritizing `globalStorageParentDir` (from `vscode.ExtensionContext.globalStorageUri`).
 */
export function resolveStateDbCandidates(globalStorageParentDir?: string): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  const push = (p: string): void => {
    if (isUncPath(p)) return
    const norm = path.normalize(p)
    if (isUncPath(norm)) return
    if (!seen.has(norm)) {
      seen.add(norm)
      candidates.push(norm)
    }
  }

  if (globalStorageParentDir && path.isAbsolute(globalStorageParentDir) && !isUncPath(globalStorageParentDir)) {
    push(path.join(globalStorageParentDir, 'state.vscdb'))
  }

  const home = os.homedir()
  if (process.platform === 'darwin') {
    push(path.join(home, 'Library', 'Application Support', 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb'))
    push(path.join(home, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb'))
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    push(path.join(appData, 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb'))
    push(path.join(appData, 'Antigravity', 'User', 'globalStorage', 'state.vscdb'))
  } else {
    const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config')
    push(path.join(configHome, 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb'))
    push(path.join(configHome, 'Antigravity', 'User', 'globalStorage', 'state.vscdb'))
  }

  return candidates
}

/**
 * Returns trusted, fixed-location candidate paths for the official `agy` CLI binary.
 * Never resolves from workspace folders or untrusted PATH entries.
 */
export function resolveAgyBinaryCandidates(): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  const push = (p: string): void => {
    if (!p || isUncPath(p) || !path.isAbsolute(p)) return
    const norm = path.normalize(p)
    if (isUncPath(norm) || seen.has(norm)) return
    seen.add(norm)
    candidates.push(norm)
  }

  const home = os.homedir()
  if (process.platform === 'win32') {
    push(path.join(home, '.gemini', 'bin', 'agy.exe'))
    push(path.join(home, '.gemini', 'antigravity', 'bin', 'agy.exe'))
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    push(path.join(localAppData, 'Programs', 'antigravity', 'bin', 'agy.exe'))
  } else {
    push(path.join(home, '.gemini', 'bin', 'agy'))
    push(path.join(home, '.gemini', 'antigravity', 'bin', 'agy'))
    if (process.platform === 'darwin') {
      push('/opt/homebrew/bin/agy')
    }
    push('/usr/local/bin/agy')
  }

  return candidates
}

async function findAgyBinary(): Promise<string | undefined> {
  for (const candidate of resolveAgyBinaryCandidates()) {
    try {
      const st = await fs.promises.stat(candidate)
      if (!st.isFile()) continue
      if (process.platform !== 'win32') {
        await fs.promises.access(candidate, fs.constants.X_OK)
      }
      return candidate
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * Queries live multi-window model group quotas (`5h`, `weekly`, current model families)
 * via the official read-only `agy usage --json` CLI without a shell.
 */
export async function readAgyCliQuota(): Promise<QuotaSnapshot | undefined> {
  const agyBin = await findAgyBinary()
  if (!agyBin) return undefined

  return await new Promise<QuotaSnapshot | undefined>(resolve => {
    try {
      execFile(
        agyBin,
        ['usage', '--json'],
        {
          shell: false,
          timeout: CLI_TIMEOUT_MS,
          maxBuffer: CLI_MAX_BUFFER_BYTES,
          windowsHide: true,
        },
        (err, stdout) => {
          if (err || typeof stdout !== 'string' || !stdout.trim()) {
            resolve(undefined)
            return
          }
          resolve(parseQuotaFromAgyUsageJson(stdout, Date.now()))
        },
      )
    } catch {
      resolve(undefined)
    }
  })
}

/**
 * Passively reads Antigravity IDE's local quota metadata from `state.vscdb`
 * using `node:sqlite` in strictly read-only mode with mtime+WAL caching.
 */
export async function readStateDbQuota(globalStorageParentDir?: string): Promise<QuotaSnapshot | undefined> {
  const candidates = resolveStateDbCandidates(globalStorageParentDir)
  for (const dbPath of candidates) {
    let st: fs.Stats
    try {
      st = await fs.promises.lstat(dbPath)
      if (!st.isFile()) continue
    } catch {
      continue
    }

    let effectiveMtime = st.mtimeMs
    let walSize = 0
    try {
      const walSt = await fs.promises.lstat(`${dbPath}-wal`)
      if (walSt.isFile()) {
        effectiveMtime = Math.max(effectiveMtime, walSt.mtimeMs)
        walSize = walSt.size
      }
    } catch {
      // No WAL file
    }

    const sizeKey = `${st.size}:${walSize}`
    const cached = quotaCache.get(dbPath)
    if (cached && cached.mtimeMs === effectiveMtime && cached.sizeKey === sizeKey) {
      if (cached.snapshot !== undefined) return cached.snapshot
      continue
    }

    try {
      const sqlite = await import('node:sqlite')
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 250 })
      try {
        db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 250;')
        const rows = db
          .prepare(
            "SELECT key, value FROM ItemTable WHERE key IN ('antigravityUnifiedStateSync.userStatus', 'antigravityUnifiedStateSync.modelCredits')",
          )
          .all() as { key: string; value: unknown }[]

        let userStatusRaw: string | undefined
        let modelCreditsRaw: string | undefined
        for (const r of rows) {
          if (r.key === 'antigravityUnifiedStateSync.userStatus' && typeof r.value === 'string') {
            userStatusRaw = r.value
          } else if (r.key === 'antigravityUnifiedStateSync.modelCredits' && typeof r.value === 'string') {
            modelCreditsRaw = r.value
          }
        }
        const snapshot = parseQuotaFromStateSync(userStatusRaw, modelCreditsRaw, effectiveMtime)
        quotaCache.set(dbPath, { mtimeMs: effectiveMtime, sizeKey, snapshot })
        if (snapshot) return snapshot
      } finally {
        db.close()
      }
    } catch {
      if (cached?.snapshot) return cached.snapshot
    }
  }

  return undefined
}

export type ReadQuotaOptions = {
  forceCliRefresh?: boolean
  awaitCli?: boolean
  onCliUpdate?: () => void
}

function triggerCliRefreshIfNeeded(options?: ReadQuotaOptions): Promise<QuotaSnapshot | undefined> | null {
  if (options?.onCliUpdate) {
    pendingCliListeners.add(options.onCliUpdate)
  }
  if (cliInFlight) return cliInFlight

  const now = Date.now()
  const elapsed = now - lastCliAttemptMs
  const shouldFetch =
    lastCliAttemptMs === 0 ||
    (options?.forceCliRefresh === true && elapsed >= CLI_FORCE_MIN_INTERVAL_MS) ||
    (cachedCliSnapshot !== undefined && elapsed >= CLI_REFRESH_TTL_MS) ||
    (cachedCliSnapshot === undefined && elapsed >= CLI_ERROR_BACKOFF_MS)

  if (!shouldFetch) return null

  lastCliAttemptMs = now
  cliInFlight = readAgyCliQuota()
    .then(snap => {
      if (snap && snap.pools.length > 0) {
        cachedCliSnapshot = snap
        const listeners = [...pendingCliListeners]
        pendingCliListeners.clear()
        for (const fn of listeners) {
          try {
            fn()
          } catch {
            // Never propagate listener errors
          }
        }
      } else {
        pendingCliListeners.clear()
      }
      return cachedCliSnapshot
    })
    .catch(() => {
      pendingCliListeners.clear()
      return cachedCliSnapshot
    })
    .finally(() => {
      cliInFlight = null
    })

  return cliInFlight
}

/**
 * Reads Antigravity quota combining live `agy usage --json` model pools (5h & weekly limits
 * across all current Gemini/Claude/GPT families) with fast local `state.vscdb` plan & credit
 * metadata. Runs `agy` asynchronously without blocking session discovery unless `awaitCli` is set.
 */
export async function readAntigravityQuota(
  globalStorageParentDir?: string,
  options?: ReadQuotaOptions,
): Promise<QuotaSnapshot | undefined> {
  const stateDbPromise = readStateDbQuota(globalStorageParentDir)
  const cliPromise = triggerCliRefreshIfNeeded(options)
  const stateDbSnap = await stateDbPromise
  if (options?.awaitCli && cliPromise) {
    await cliPromise
  }
  return mergeQuotaSnapshots(cachedCliSnapshot, stateDbSnap)
}
