import fs from "node:fs"
import path from "node:path"

/**
 * OpenCode host agent: an `agy` custom agent that removes every default
 * Antigravity prompt section and built-in tool, so OpenCode supplies the whole
 * system prompt (`_meta.antigravity.systemPrompt.append` on `session/new`) and
 * every tool (the `oc` MCP relay, loaded eagerly). Documented `agy` features:
 * https://antigravity.google/docs/subagents (custom agents, `excludeDefaultComponents`).
 *
 * `agy` keeps `manage_task`, `list_resources` and `read_resource` even in an
 * empty agent; those are its core components and cannot be removed.
 */
export const HOST_AGENT_NAME = "opencode-host"

export const HOST_AGENT_MARKDOWN = `---
name: ${HOST_AGENT_NAME}
description: Host agent for OpenCode, written by the opencode-antigravity-acp plugin. OpenCode supplies the system prompt and every tool. Not for delegation.
tools: []
excludeDefaultComponents: true
inheritCustomizations: false
mainAgent: true
subagent: false
hidden: true
---

# System Prompt
You are running inside OpenCode. OpenCode supplies your instructions and all of your tools.
`

/** Path of the host agent file inside an `agy` gemini directory. */
export function hostAgentPath(geminiDir: string): string {
  return path.join(geminiDir, "config", "agents", `${HOST_AGENT_NAME}.md`)
}

/**
 * Writes the host agent file when it is missing or differs. Interactive
 * OpenCode and a City may share one gemini directory, so the write is atomic
 * (temporary file + rename) and skipped when the content already matches.
 */
export function ensureHostAgentFile(geminiDir: string): string {
  const target = hostAgentPath(geminiDir)
  const current = (): string | undefined => {
    try {
      return fs.readFileSync(target, "utf8")
    } catch {
      return undefined
    }
  }
  if (current() === HOST_AGENT_MARKDOWN) return target
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(tmp, HOST_AGENT_MARKDOWN, { mode: 0o644 })
    fs.renameSync(tmp, target)
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {}
    // Another process (interactive OpenCode or a City) may have written it.
    if (current() === HOST_AGENT_MARKDOWN) return target
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(`Cannot write the agy host agent file ${target}: ${reason}`)
  }
  return target
}

/** `_meta` for `session/new` / `session/resume` in host mode. */
export function hostSessionMeta(systemText: string): Record<string, unknown> {
  const antigravity: Record<string, unknown> = {
    // ACP-supplied MCP servers load lazily through `call_mcp_tool` by default;
    // OpenCode's tools must be first-class functions the model can see.
    forceAllToolsEager: true,
    eagerMcpServers: ["oc"],
  }
  if (systemText.trim().length > 0) {
    antigravity.systemPrompt = { append: systemText }
  }
  return { antigravity }
}
