import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/** Default 1M context window advertised for Antigravity ACP models in OpenCode. */
export const DEFAULT_ACP_CONTEXT_LIMIT = 1_048_576
/**
 * Headroom reserved below OpenCode's compaction trigger so `agy` compacts
 * in-session before OpenCode's post-turn check (`input + cache + output + reasoning`) fires.
 */
export const AUTO_COMPACT_HEADROOM_MAX = 48_000
export const AUTO_COMPACT_HEADROOM_RATIO = 0.12
/** Minimum safe `AGY_CLI_AUTO_COMPACT_OVERRIDE` (below ~65k+overhead, `agy` rejects serialization). */
export const MIN_AUTO_COMPACT_OVERRIDE = 100_000

const MAX_CONFIG_BYTES = 1024 * 1024
const PERCENT_RE = /^\s*(\d+(?:\.\d+)?)\s*%\s*$/
const TOKEN_SHORTHAND_RE = /^\s*(\d+(?:\.\d+)?)\s*([kKmM])?\s*$/

export interface OpenCodeCompactionConfig {
  readonly auto?: boolean
  readonly buffer?: number | string
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  if (typeof value !== "string") return false
  const norm = value.trim().toLowerCase()
  return norm === "1" || norm === "true" || norm === "yes"
}

/**
 * Strips leading UTF-8 BOM, JSONC line/block comments, and trailing commas
 * outside string literals so OpenCode's `opencode.jsonc` files can be parsed with `JSON.parse`.
 */
export function stripJsoncCommentsAndTrailingCommas(raw: string): string {
  const input = raw.startsWith("\uFEFF") ? raw.slice(1) : raw
  let stripped = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    const next = input[i + 1]
    if (inString) {
      stripped += ch
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      stripped += ch
      continue
    }
    if (ch === "/" && next === "/") {
      i += 2
      while (i < input.length && input[i] !== "\n" && input[i] !== "\r") i++
      if (i < input.length) stripped += input[i]
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++
      i++
      continue
    }
    stripped += ch
  }

  let out = ""
  inString = false
  escaped = false
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ",") {
      let j = i + 1
      while (j < stripped.length && /\s/.test(stripped[j])) j++
      if (stripped[j] === "}" || stripped[j] === "]") {
        continue
      }
    }
    out += ch
  }
  return out
}

function parseJsoncObject(raw: string): Record<string, unknown> | undefined {
  if (!raw || raw.length > MAX_CONFIG_BYTES) return undefined
  try {
    const parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(raw))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

function readJsoncObject(filePath: string): Record<string, unknown> | undefined {
  let st: fs.Stats
  try {
    st = fs.statSync(filePath)
  } catch {
    return undefined
  }
  if (!st.isFile() || st.size <= 0 || st.size > MAX_CONFIG_BYTES) return undefined
  try {
    return parseJsoncObject(fs.readFileSync(filePath, "utf8"))
  } catch {
    return undefined
  }
}

function parseBufferField(value: unknown): number | string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value
  }
  if (typeof value === "string" && PERCENT_RE.test(value)) {
    return value.trim()
  }
  return undefined
}

function collectProjectDirsUpToGitRoot(cwd: string): string[] {
  const dirs: string[] = []
  let current = path.resolve(cwd)
  for (;;) {
    dirs.push(current)
    try {
      fs.lstatSync(path.join(current, ".git"))
      // Reached git root (file for worktrees/submodules, dir for standard repos).
      return dirs.reverse()
    } catch {}
    const parent = path.dirname(current)
    if (parent === current) {
      // No git root found: match OpenCode by applying only cwd itself.
      return [path.resolve(cwd)]
    }
    current = parent
  }
}

/**
 * Reads OpenCode's layered `compaction` settings (`auto`, `buffer`/`reserved`)
 * matching OpenCode's exact precedence order:
 * 1. Global config (`XDG_CONFIG_HOME/opencode` or `HOME/.config/opencode`)
 * 2. Project config walking from git root down to `cwd` (skipped when
 *    `OPENCODE_CONFIG_PROJECT_DISABLE` / `OPENCODE_DISABLE_PROJECT_CONFIG` is truthy)
 * 3. `OPENCODE_CONFIG_DIR` (`opencode.json` / `opencode.jsonc`)
 * 4. `OPENCODE_CONFIG` (explicit file path)
 * 5. `OPENCODE_CONFIG_CONTENT` (inline JSON/JSONC, highest precedence)
 */
export function readOpenCodeCompactionConfig(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly cwd?: string
}): OpenCodeCompactionConfig | undefined {
  const env = options?.env
  const readEnv = (key: string): string | undefined =>
    env ? env[key]?.trim() : process.env[key]?.trim()

  const xdgConfig = readEnv("XDG_CONFIG_HOME")
  const home = env
    ? env.HOME?.trim() || env.USERPROFILE?.trim()
    : process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || os.homedir()

  const candidateFiles: string[] = []

  // 1. Global config
  const globalDir = xdgConfig
    ? path.join(xdgConfig, "opencode")
    : home
      ? path.join(home, ".config", "opencode")
      : undefined
  if (globalDir) {
    candidateFiles.push(
      path.join(globalDir, "opencode.json"),
      path.join(globalDir, "opencode.jsonc"),
    )
  }

  // 2. Project config (root -> cwd), unless explicitly disabled
  const rawDisableProject =
    readEnv("OPENCODE_CONFIG_PROJECT_DISABLE") ?? readEnv("OPENCODE_DISABLE_PROJECT_CONFIG")
  const projectConfigDisabled = isTruthyEnvFlag(rawDisableProject)
  const cwd = options?.cwd?.trim()
  if (cwd && !projectConfigDisabled) {
    for (const dir of collectProjectDirsUpToGitRoot(cwd)) {
      candidateFiles.push(
        path.join(dir, "opencode.json"),
        path.join(dir, "opencode.jsonc"),
        path.join(dir, ".opencode", "opencode.json"),
        path.join(dir, ".opencode", "opencode.jsonc"),
      )
    }
  }

  // 3. Explicit config directory
  const configDir = readEnv("OPENCODE_CONFIG_DIR")
  if (configDir) {
    candidateFiles.push(
      path.join(configDir, "opencode.json"),
      path.join(configDir, "opencode.jsonc"),
    )
  }

  // 4. Explicit config file
  const configFile = readEnv("OPENCODE_CONFIG")
  if (configFile) {
    candidateFiles.push(configFile)
  }

  let auto: boolean | undefined
  let buffer: number | string | undefined
  let found = false

  const applyDoc = (doc: Record<string, unknown> | undefined): void => {
    const comp = doc?.compaction
    if (!comp || typeof comp !== "object" || Array.isArray(comp)) return
    const rec = comp as Record<string, unknown>
    if (typeof rec.auto === "boolean") {
      auto = rec.auto
      found = true
    }
    const nextBuffer = parseBufferField(rec.buffer) ?? parseBufferField(rec.reserved)
    if (nextBuffer !== undefined) {
      buffer = nextBuffer
      found = true
    }
  }

  for (const filePath of candidateFiles) {
    applyDoc(readJsoncObject(filePath))
  }

  // 5. Inline config content (highest precedence)
  const inlineContent = readEnv("OPENCODE_CONFIG_CONTENT")
  if (inlineContent) {
    applyDoc(parseJsoncObject(inlineContent))
  }

  return found ? { auto, buffer } : undefined
}

/**
 * Computes the `AGY_CLI_AUTO_COMPACT_OVERRIDE` token limit matching OpenCode's
 * `compaction.buffer`, subtracting headroom so `agy acp` performs non-destructive
 * in-session compaction before OpenCode's post-turn trigger fires.
 */
export function computeAgyAutoCompactLimitFromBuffer(
  buffer: number | string,
  contextLimit = DEFAULT_ACP_CONTEXT_LIMIT,
): number | undefined {
  if (!Number.isFinite(contextLimit) || contextLimit <= 0) return undefined
  let reserve: number
  if (typeof buffer === "number") {
    if (!Number.isFinite(buffer) || buffer <= 0 || buffer >= contextLimit) return undefined
    reserve = buffer
  } else if (typeof buffer === "string") {
    const match = PERCENT_RE.exec(buffer)
    if (!match) return undefined
    const pct = Number.parseFloat(match[1])
    if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) return undefined
    reserve = Math.round((contextLimit * pct) / 100)
  } else {
    return undefined
  }
  const trigger = Math.round(contextLimit - reserve)
  if (trigger < MIN_AUTO_COMPACT_OVERRIDE) return undefined
  const margin = Math.min(AUTO_COMPACT_HEADROOM_MAX, Math.floor(trigger * AUTO_COMPACT_HEADROOM_RATIO))
  return Math.max(MIN_AUTO_COMPACT_OVERRIDE, trigger - margin)
}

export function normalizeAutoCompactOverrideOption(
  raw: unknown,
  contextLimit = DEFAULT_ACP_CONTEXT_LIMIT,
): string | false | undefined {
  if (raw === false || raw === 0) return false
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < MIN_AUTO_COMPACT_OVERRIDE) return undefined
    return String(Math.round(raw))
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    const lower = trimmed.toLowerCase()
    if (lower === "false" || lower === "off" || lower === "0") return false

    const pctMatch = PERCENT_RE.exec(trimmed)
    if (pctMatch) {
      const pct = Number.parseFloat(pctMatch[1])
      if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return undefined
      if (Math.round((contextLimit * pct) / 100) < MIN_AUTO_COMPACT_OVERRIDE) return undefined
      return trimmed
    }

    const tokMatch = TOKEN_SHORTHAND_RE.exec(trimmed)
    if (tokMatch) {
      const n = Number.parseFloat(tokMatch[1])
      const suffix = tokMatch[2]?.toLowerCase()
      const mult = suffix === "m" ? 1_000_000 : suffix === "k" ? 1_000 : 1
      const tokens = Math.round(n * mult)
      if (!Number.isFinite(tokens) || tokens < MIN_AUTO_COMPACT_OVERRIDE) return undefined
      return trimmed
    }

    return undefined
  }
  return undefined
}

function hasExplicitEnvOverride(
  env: Readonly<Record<string, string | undefined>> | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (!env) return false
  if (platform === "win32") {
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === "agy_cli_auto_compact_override" && typeof v === "string" && v.trim()) {
        return true
      }
    }
    return false
  }
  return typeof env.AGY_CLI_AUTO_COMPACT_OVERRIDE === "string" && env.AGY_CLI_AUTO_COMPACT_OVERRIDE.trim().length > 0
}

/**
 * Resolves the `AGY_CLI_AUTO_COMPACT_OVERRIDE` value to inject when spawning a
 * primary `agy acp` process.
 *
 * Precedence:
 * 1. Existing `AGY_CLI_AUTO_COMPACT_OVERRIDE` in the child spawn `env` (preserved untouched; returns `undefined`).
 * 2. Explicit plugin option `autoCompactOverride` (`false` / `0` / `"off"` disables auto-derivation).
 * 3. OpenCode's configured `compaction.buffer` from `configEnv` (the OpenCode server's environment,
 *    defaulting to `env` when omitted) when `compaction.auto !== false`, translated with headroom
 *    so `agy` compacts mid-turn in-session instead of crossing OpenCode's post-turn trigger.
 */
export function resolveAutoCompactOverride(options: {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly configEnv?: Readonly<Record<string, string | undefined>>
  readonly cwd?: string
  readonly optionOverride?: unknown
  readonly contextLimit?: number
  readonly platform?: NodeJS.Platform
}): string | undefined {
  const platform = options.platform ?? process.platform
  const spawnEnv = options.env ?? process.env
  if (hasExplicitEnvOverride(spawnEnv, platform)) return undefined

  const normalizedOpt = normalizeAutoCompactOverrideOption(options.optionOverride, options.contextLimit)
  if (normalizedOpt === false) return undefined
  if (typeof normalizedOpt === "string") return normalizedOpt

  const compaction = readOpenCodeCompactionConfig({
    env: options.configEnv ?? options.env,
    cwd: options.cwd,
  })
  if (!compaction || compaction.auto === false || compaction.buffer === undefined) {
    return undefined
  }
  const computed = computeAgyAutoCompactLimitFromBuffer(compaction.buffer, options.contextLimit)
  return computed !== undefined ? String(computed) : undefined
}
