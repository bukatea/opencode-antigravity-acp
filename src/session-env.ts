import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const MAX_ENV_FILE_BYTES = 1024 * 1024

// Directory-valued City env keys that a headless session's tools legitimately
// access outside its own cwd (e.g., Mayor's cwd is <city>/.gc/agents/mayor
// while GC_CITY is <city> and HOME is <support>/home).
const EXTRA_DIR_KEYS = [
  "GC_CITY",
  "GC_HOME",
  "HOME",
  "TMPDIR",
  "GC_BEADS_SCOPE_ROOT",
] as const

// Safe host-level agy/proxy/TLS keys preserved when absent from sessionEnv.
// Never copies server-only credentials (CLAUDE_CODE_OAUTH_TOKEN, CLIPROXY_API_KEY,
// OPENAI_API_KEY, OPENCODE_SERVER_PASSWORD, etc.) or OPENCODE_SESSION_ID (which
// is always stamped explicitly per OpenCode session so a parent process's session
// ID never leaks into unrelated sessions).
const SAFE_HOST_ENV_KEYS = [
  "AGY_BIN",
  "AGY_CLI_AUTO_COMPACT_OVERRIDE",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "ANTIGRAVITY_ACP_AUTH_METHOD",
  "ANTIGRAVITY_ACP_CODE_MODE",
  "ANTIGRAVITY_ACP_HOME",
  "ANTIGRAVITY_ACP_INCLUDE_DEFAULT_CUSTOMIZATIONS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const

export class SessionEnvUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SessionEnvUnavailableError"
  }
}

export interface ResolvedSessionEnv {
  readonly env: Readonly<Record<string, string>>
  readonly extraDirs: readonly string[]
  readonly signature: string
  readonly sourcePath: string
}

export interface SessionEnvResolveOptions {
  readonly runsDir?: string
  readonly activityRoot?: string
  readonly cwd?: string
}

export function isCitySessionMetadata(sessionInfo: unknown): boolean {
  const metadata = (sessionInfo as { metadata?: Record<string, unknown> } | null | undefined)?.metadata
  if (!metadata || typeof metadata !== "object") return false
  const inc = metadata.exac_incarnation
  const fork = metadata.exac_owner_fork
  return (
    (typeof inc === "string" && inc.trim().length > 0) ||
    (typeof fork === "string" && fork.trim().length > 0) ||
    fork === true
  )
}

function isOwnedPrivateDir(dirPath: string): boolean {
  let st: fs.Stats
  try {
    st = fs.lstatSync(dirPath)
  } catch {
    return false
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return false
  if (process.platform !== "win32" && typeof process.getuid === "function") {
    if (st.uid !== process.getuid() || (st.mode & 0o022) !== 0) return false
  }
  return true
}

function readPrivateJsonObject(filePath: string): Record<string, unknown> | undefined {
  if (!isOwnedPrivateDir(path.dirname(filePath))) return undefined
  const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0)
  let fd: number
  try {
    fd = fs.openSync(filePath, flags)
  } catch {
    return undefined
  }
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.size <= 0 || st.size > MAX_ENV_FILE_BYTES) {
      return undefined
    }
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
        return undefined
      }
    }
    const parsed = JSON.parse(fs.readFileSync(fd, "utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  } finally {
    try {
      fs.closeSync(fd)
    } catch {}
  }
}

function extractStringRecord(obj: unknown): Record<string, string> | undefined {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [k, v] of Object.entries(obj)) {
    if (!k || k.includes("\0") || typeof v !== "string") continue
    out[k] = v
    count++
  }
  return count > 0 ? out : undefined
}

function collectExtraDirs(env: Readonly<Record<string, string>>, cwd?: string): string[] {
  const resolvedCwd = cwd ? path.resolve(cwd) : undefined
  const seen = new Set<string>()
  if (resolvedCwd) seen.add(resolvedCwd)
  const dirs: string[] = []
  for (const key of EXTRA_DIR_KEYS) {
    const raw = env[key]?.trim()
    if (!raw || !path.isAbsolute(raw)) continue
    const resolved = path.resolve(raw)
    if (seen.has(resolved)) continue
    try {
      if (fs.statSync(resolved).isDirectory()) {
        seen.add(resolved)
        dirs.push(resolved)
      }
    } catch {}
  }
  return dirs
}

function computeSignature(
  env: Readonly<Record<string, string>>,
  extraDirs: readonly string[],
): string {
  const entries = Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const sortedDirs = [...extraDirs].sort()
  return createHash("sha256")
    .update(JSON.stringify([entries, sortedDirs]))
    .digest("hex")
}

/**
 * Resolves a per-session tool environment for headless City sessions from
 * Exac's private 0600 session-env files (incarnation `<runs>/<inc>/session-env.json`
 * or owner-fork `<activityRoot>/forks/<sessionID>.env`). Returns `undefined` for
 * ordinary interactive OpenCode sessions that do not declare a per-session env file.
 */
export function resolveSessionEnv(
  sessionID: string,
  sessionInfo: unknown,
  options?: SessionEnvResolveOptions,
): ResolvedSessionEnv | undefined {
  const runsDir = (options?.runsDir ?? process.env.EXAC_REDACT_SCOPE_RUNS)?.trim()
  const metadata = (sessionInfo as { metadata?: Record<string, unknown> } | null | undefined)?.metadata
  const incarnation =
    typeof metadata?.exac_incarnation === "string" ? metadata.exac_incarnation.trim() : undefined

  if (runsDir && path.isAbsolute(runsDir) && incarnation && SAFE_SEGMENT.test(incarnation)) {
    const filePath = path.join(runsDir, incarnation, "session-env.json")
    const parsed = readPrivateJsonObject(filePath)
    const env = extractStringRecord(parsed)
    if (env) {
      const extraDirs = collectExtraDirs(env, options?.cwd)
      return {
        env,
        extraDirs,
        signature: computeSignature(env, extraDirs),
        sourcePath: filePath,
      }
    }
  }

  const activityRoot = (options?.activityRoot ?? process.env.EXAC_OPENCODE_ACTIVITY_ROOT)?.trim()
  if (activityRoot && path.isAbsolute(activityRoot) && SAFE_SEGMENT.test(sessionID)) {
    const filePath = path.join(activityRoot, "forks", `${sessionID}.env`)
    const parsed = readPrivateJsonObject(filePath)
    const env = extractStringRecord(parsed)
    if (env) {
      const extraDirs = collectExtraDirs(env, options?.cwd)
      return {
        env,
        extraDirs,
        signature: computeSignature(env, extraDirs),
        sourcePath: filePath,
      }
    }
  }

  return undefined
}

/**
 * Builds the base environment for spawning `agy acp` in a session with a
 * resolved per-session tool environment. Starts strictly from `sessionEnv` so
 * server-only credentials never leak into the ACP process, while preserving
 * safe host-level agy/proxy/TLS settings and `EXAC_OPENCODE_HEADLESS=1` when
 * absent. `OPENCODE_SESSION_ID` is never copied from `hostEnv`; when a real
 * OpenCode `sessionID` is provided it is explicitly stamped for this session
 * (matching what OpenCode sets for its native bash tool so Exac gates can
 * verify the calling session's model), and otherwise scrubbed.
 */
export function buildSessionSpawnEnv(
  sessionEnv: Readonly<Record<string, string>>,
  hostEnv: NodeJS.ProcessEnv = process.env,
  sessionID?: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...sessionEnv }
  delete env.ANTIGRAVITY_ACP_DANGEROUSLY_SKIP_PERMISSIONS
  for (const key of SAFE_HOST_ENV_KEYS) {
    if (env[key] === undefined && hostEnv[key] !== undefined) {
      env[key] = hostEnv[key]
    }
  }
  if (env.EXAC_OPENCODE_HEADLESS === undefined && hostEnv.EXAC_OPENCODE_HEADLESS === "1") {
    env.EXAC_OPENCODE_HEADLESS = "1"
  }
  const trimmedSessionId = sessionID?.trim()
  if (trimmedSessionId && trimmedSessionId !== "__default__") {
    env.OPENCODE_SESSION_ID = trimmedSessionId
  } else {
    delete env.OPENCODE_SESSION_ID
  }
  return env
}
