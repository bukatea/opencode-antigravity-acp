import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { buildAgySpawnArgs, resolveEffectiveGeminiDir } from "../src/acp-client.js"
import {
  HOST_AGENT_MARKDOWN,
  HOST_AGENT_NAME,
  ensureHostAgentFile,
  hostAgentPath,
  hostSessionMeta,
} from "../src/host-agent.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

let previousPreamble: string | undefined
beforeEach(() => {
  previousPreamble = process.env.ANTIGRAVITY_ACP_PREAMBLE
  process.env.ANTIGRAVITY_ACP_PREAMBLE = "off"
})
afterEach(() => {
  if (previousPreamble === undefined) delete process.env.ANTIGRAVITY_ACP_PREAMBLE
  else process.env.ANTIGRAVITY_ACP_PREAMBLE = previousPreamble
})

function makeCtx(options: Record<string, unknown>, instructions?: Array<{ key: string; value: string }>) {
  const store = new Map<string, unknown>()
  return {
    options,
    location: { directory: "/tmp/acp-host-test" },
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    },
    session: {
      get: () => Effect.succeed({ location: { directory: "/tmp/acp-host-test" } }),
      update: () => Effect.void,
      instructions: { entry: { list: () => Effect.succeed(instructions ?? []) } },
    },
    permission: { assert: () => Effect.void },
  } as any
}

function makeFakeProc(record: { newSessions: any[]; resumes: any[]; prompts: any[][]; spawnOptions: any[] }) {
  return (opts: any) => {
    record.spawnOptions.push(opts)
    let closed = false
    return {
      get isClosed() {
        return closed
      },
      initialize: async () => ({}),
      authenticate: async () => ({}),
      newSession: async (params: any) => {
        record.newSessions.push(params)
        return { sessionId: `acp-host-${record.newSessions.length}` }
      },
      resumeSession: async (params: any) => {
        record.resumes.push(params)
        return { sessionId: params.sessionId }
      },
      setModel: async () => {},
      setMode: async () => {},
      setConfigOption: async () => {},
      closeSession: async () => {},
      notifyCancel: () => {},
      cancel: async () => {},
      prompt: async (_sid: string, blocks: any[]) => {
        record.prompts.push(blocks)
        return { stopReason: "end_turn" }
      },
      dispose: async () => {
        closed = true
      },
    } as any
  }
}

async function drain(stream: ReadableStream<any>) {
  const reader = stream.getReader()
  const parts: any[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return parts
    parts.push(value)
  }
}

const TOOLS = {
  read: { description: "Read a file", input: { type: "object", properties: { filePath: { type: "string" } } } },
  task: { description: "Start an OpenCode subagent", input: { type: "object", properties: { prompt: { type: "string" } } } },
  question: { description: "Ask the user", input: { type: "object" } },
}

describe("host agent file", () => {
  test("is written once, atomically, and left alone when unchanged", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-host-agent-"))
    try {
      const file = ensureHostAgentFile(dir)
      expect(file).toBe(path.join(dir, "config", "agents", `${HOST_AGENT_NAME}.md`))
      expect(fs.readFileSync(file, "utf8")).toBe(HOST_AGENT_MARKDOWN)
      const mtime = fs.statSync(file).mtimeMs
      ensureHostAgentFile(dir)
      expect(fs.statSync(file).mtimeMs).toBe(mtime)
      fs.writeFileSync(file, "stale")
      ensureHostAgentFile(dir)
      expect(fs.readFileSync(file, "utf8")).toBe(HOST_AGENT_MARKDOWN)
      expect(fs.readdirSync(path.dirname(file))).toEqual([`${HOST_AGENT_NAME}.md`])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("removes agy's default prompt sections and built-in tools", () => {
    expect(HOST_AGENT_MARKDOWN).toContain("excludeDefaultComponents: true")
    expect(HOST_AGENT_MARKDOWN).toContain("tools: []")
    expect(HOST_AGENT_MARKDOWN).toContain("inheritCustomizations: false")
    expect(HOST_AGENT_MARKDOWN).toContain("subagent: false")
  })

  test("lands in the gemini dir agy will use", () => {
    expect(resolveEffectiveGeminiDir({ cwd: "/", homeDir: "/home/u" }, { HOME: "/city/home" }, { HOME: "/city/home" })).toBe(
      "/home/u/.gemini",
    )
    expect(resolveEffectiveGeminiDir({ cwd: "/" }, { HOME: "/home/v" }, { HOME: "/home/v" })).toBe("/home/v/.gemini")
    expect(hostAgentPath("/home/v/.gemini")).toBe("/home/v/.gemini/config/agents/opencode-host.md")
  })

  test("spawn args select the host agent only in host mode", () => {
    expect(buildAgySpawnArgs({ cwd: "/", hostAgent: true }, {})).toEqual([
      "acp",
      "--stdio",
      "--process-per-session",
      "--agent",
      HOST_AGENT_NAME,
    ])
    expect(buildAgySpawnArgs({ cwd: "/" }, {})).not.toContain("--agent")
  })

  test("session meta sends the system prompt and loads OpenCode tools eagerly", () => {
    expect(hostSessionMeta("Be OpenCode.")).toEqual({
      antigravity: { forceAllToolsEager: true, eagerMcpServers: ["oc"], systemPrompt: { append: "Be OpenCode." } },
    })
    expect(hostSessionMeta("  ")).toEqual({ antigravity: { forceAllToolsEager: true, eagerMcpServers: ["oc"] } })
  })
})

describe("host mode bridge", () => {
  test("sends OpenCode's system prompt and every OpenCode tool, never session instructions in the prompt", async () => {
    const record = { newSessions: [] as any[], resumes: [] as any[], prompts: [] as any[][], spawnOptions: [] as any[] }
    const bridge = new SessionBridgeManager(
      makeCtx({ hostAgent: true, codeMode: false }, [{ key: "gas-city-prime", value: "ROLE PROMPT" }]),
      "/tmp/acp-host-test",
      undefined,
      { createProc: makeFakeProc(record) },
    )
    expect(bridge.hostAgent).toBe(true)
    // codeMode: false is overridden: host mode needs the relay.
    expect(bridge.getState("ses-host").codeModeEnabled).toBe(true)
    bridge.updateContextSnapshot("ses-host", { systemText: "OPENCODE SYSTEM\n\nROLE PROMPT", agent: "worker", tools: TOOLS })
    const names = (bridge as any).getOrCreateSession("ses-host").contextSnapshot.mcpDescriptors.map((d: any) => d.name)
    expect(names).toEqual(expect.arrayContaining(["read", "task", "question"]))

    const lm = bridge.createLanguageModel("gemini-4-hydrogen")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-host" },
    } as any)
    await drain(res.stream)
    expect(record.spawnOptions[0].hostAgent).toBe(true)
    expect(record.newSessions).toHaveLength(1)
    expect(record.newSessions[0].mcpServers).toHaveLength(1)
    expect(record.newSessions[0].meta).toEqual(hostSessionMeta("OPENCODE SYSTEM\n\nROLE PROMPT"))
    expect(record.prompts).toEqual([[{ type: "text", text: "hello" }]])

    // The Code Mode toggle cannot remove the relay in host mode.
    await bridge.setCodeMode("ses-host", false)
    expect(bridge.getState("ses-host").codeModeEnabled).toBe(true)
    await bridge.disposeAll()
  })

  test("a changed system prompt starts a fresh agy session with a history handoff", async () => {
    const record = { newSessions: [] as any[], resumes: [] as any[], prompts: [] as any[][], spawnOptions: [] as any[] }
    const bridge = new SessionBridgeManager(makeCtx({ hostAgent: true }), "/tmp/acp-host-test", undefined, {
      createProc: makeFakeProc(record),
    })
    const lm = bridge.createLanguageModel("gemini-4-hydrogen")
    bridge.updateContextSnapshot("ses-host-2", { systemText: "PROMPT V1", agent: "worker", tools: TOOLS })
    await drain(
      (
        await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "first" }] }],
          headers: { "x-opencode-session-id": "ses-host-2" },
        } as any)
      ).stream,
    )
    bridge.updateContextSnapshot("ses-host-2", { systemText: "PROMPT V2", agent: "worker", tools: TOOLS })
    await drain(
      (
        await lm.doStream({
          prompt: [
            { role: "user", content: [{ type: "text", text: "first" }] },
            { role: "assistant", content: [{ type: "text", text: "ok", providerOptions: { "antigravity-acp": { acp: true } } }] },
            { role: "user", content: [{ type: "text", text: "second" }] },
          ],
          headers: { "x-opencode-session-id": "ses-host-2" },
        } as any)
      ).stream,
    )
    expect(record.newSessions).toHaveLength(2)
    expect(record.newSessions[1].meta).toEqual(hostSessionMeta("PROMPT V2"))
    const second = JSON.stringify(record.prompts[1])
    expect(second).toContain("first")
    expect(second).toContain("second")
    await bridge.disposeAll()
  })

  test("a resumed session gets the system prompt again", async () => {
    const record = { newSessions: [] as any[], resumes: [] as any[], prompts: [] as any[][], spawnOptions: [] as any[] }
    const ctx = makeCtx({ hostAgent: true })
    await Effect.runPromise(ctx.storage.set("antigravity-acp:session:ses-host-3", "acp-stored-1"))
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-test", undefined, { createProc: makeFakeProc(record) })
    bridge.updateContextSnapshot("ses-host-3", { systemText: "PROMPT", agent: "worker", tools: TOOLS })
    const lm = bridge.createLanguageModel("gemini-4-hydrogen")
    await drain(
      (
        await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "back again" }] }],
          headers: { "x-opencode-session-id": "ses-host-3" },
        } as any)
      ).stream,
    )
    expect(record.resumes).toHaveLength(1)
    expect(record.resumes[0].meta).toEqual(hostSessionMeta("PROMPT"))
    await bridge.disposeAll()
  })
})
