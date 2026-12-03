import { mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isEnoentError } from './utils/errors.js'

export type ModelProvider = 'anthropic' | 'openai-compatible'

export type ModelCapabilitiesConfig = {
  contextWindow?: number
  maxOutputTokens?: number
  supportsTools?: boolean
}

export type MiniCodeSettings = {
  provider?: ModelProvider
  baseUrl?: string
  env?: Record<string, string | number>
  model?: string
  contextWindow?: number
  maxOutputTokens?: number
  supportsTools?: boolean
  models?: Record<string, ModelCapabilitiesConfig>
  mcpServers?: Record<string, McpServerConfig>
}

export type McpServerConfig = {
  command: string
  args?: string[]
  env?: Record<string, string | number>
  url?: string
  headers?: Record<string, string | number>
  cwd?: string
  enabled?: boolean
  protocol?: 'auto' | 'content-length' | 'newline-json' | 'streamable-http'
}

export type RuntimeConfig = {
  provider?: ModelProvider
  model: string
  baseUrl: string
  authToken?: string
  apiKey?: string
  contextWindow?: number
  maxOutputTokens?: number
  supportsTools?: boolean
  mcpServers: Record<string, McpServerConfig>
  sourceSummary: string
}

export type McpConfigScope = 'user' | 'project'

export const MINI_CODE_DIR = process.env.MINI_CODE_HOME
  ? path.resolve(process.env.MINI_CODE_HOME)
  : path.join(os.homedir(), '.mini-code')
export const MINI_CODE_SETTINGS_PATH = path.join(MINI_CODE_DIR, 'settings.json')
export const MINI_CODE_HISTORY_PATH = path.join(MINI_CODE_DIR, 'history.jsonl')
export const MINI_CODE_PERMISSIONS_PATH = path.join(MINI_CODE_DIR, 'permissions.json')
export const MINI_CODE_MCP_PATH = path.join(MINI_CODE_DIR, 'mcp.json')
export const MINI_CODE_MCP_TOKENS_PATH = path.join(MINI_CODE_DIR, 'mcp-tokens.json')
export const MINI_CODE_PROJECTS_DIR = path.join(MINI_CODE_DIR, 'projects')
export const CLAUDE_SETTINGS_PATH = path.join(os.homedir(), '.claude', 'settings.json')
export const PROJECT_MCP_PATH = path.join(process.cwd(), '.mcp.json')
const TRUST_PROJECT_MCP_ENV = 'MINI_CODE_TRUST_PROJECT_MCP'

export function shouldLoadProjectMcpConfig(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = String(env[TRUST_PROJECT_MCP_ENV] ?? '').trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes' || value === 'on'
}

export async function readMcpTokensFile(
  filePath = MINI_CODE_MCP_TOKENS_PATH,
): Promise<Record<string, string>> {
  try {
    const content = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(content) as unknown
    if (typeof parsed !== 'object' || parsed === null) {
      return {}
    }
    return parsed as Record<string, string>
  } catch (error) {
    if (isEnoentError(error)) return {}
    throw error
  }
}

export async function saveMcpTokensFile(
  tokens: Record<string, string>,
  filePath = MINI_CODE_MCP_TOKENS_PATH,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, `${JSON.stringify(tokens, null, 2)}\n`, 'utf8')
}

async function readSettingsFile(filePath: string): Promise<MiniCodeSettings> {
  try {
    const content = await readFile(filePath, 'utf8')
    return JSON.parse(content) as MiniCodeSettings
  } catch (error) {
    if (isEnoentError(error)) {
      return {}
    }

    throw error
  }
}

export async function readMcpConfigFile(
  filePath: string,
): Promise<Record<string, McpServerConfig>> {
  try {
    const content = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(content) as unknown
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('mcpServers' in parsed) ||
      typeof parsed.mcpServers !== 'object' ||
      parsed.mcpServers === null
    ) {
      return {}
    }

    return parsed.mcpServers as Record<string, McpServerConfig>
  } catch (error) {
    if (isEnoentError(error)) {
      return {}
    }

    throw error
  }
}

export function getMcpConfigPath(
  scope: McpConfigScope,
  cwd = process.cwd(),
): string {
  return scope === 'project' ? path.join(cwd, '.mcp.json') : MINI_CODE_MCP_PATH
}

export async function loadScopedMcpServers(
  scope: McpConfigScope,
  cwd = process.cwd(),
): Promise<Record<string, McpServerConfig>> {
  return readMcpConfigFile(getMcpConfigPath(scope, cwd))
}

export async function saveScopedMcpServers(
  scope: McpConfigScope,
  servers: Record<string, McpServerConfig>,
  cwd = process.cwd(),
): Promise<void> {
  const targetPath = getMcpConfigPath(scope, cwd)
  await mkdir(path.dirname(targetPath), { recursive: true })
  await writeFile(
    targetPath,
    `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`,
    'utf8',
  )
}

function mergeSettings(
  base: MiniCodeSettings,
  override: MiniCodeSettings,
): MiniCodeSettings {
  const mergedMcpServers = {
    ...(base.mcpServers ?? {}),
  }

  for (const [name, server] of Object.entries(override.mcpServers ?? {})) {
    mergedMcpServers[name] = {
      ...(mergedMcpServers[name] ?? {}),
      ...server,
      env: {
        ...(mergedMcpServers[name]?.env ?? {}),
        ...(server.env ?? {}),
      },
      headers: {
        ...(mergedMcpServers[name]?.headers ?? {}),
        ...(server.headers ?? {}),
      },
    }
  }

  const mergedModels = {
    ...(base.models ?? {}),
  }

  for (const [name, caps] of Object.entries(override.models ?? {})) {
    mergedModels[name] = {
      ...(mergedModels[name] ?? {}),
      ...caps,
    }
  }

  return {
    ...base,
    ...override,
    env: {
      ...(base.env ?? {}),
      ...(override.env ?? {}),
    },
    ...(Object.keys(mergedModels).length > 0 ? { models: mergedModels } : {}),
    mcpServers: mergedMcpServers,
  }
}

export async function loadEffectiveSettings(
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<MiniCodeSettings> {
  const cwd = options.cwd ?? process.cwd()
  const projectMcpConfig = shouldLoadProjectMcpConfig(options.env)
    ? readMcpConfigFile(getMcpConfigPath('project', cwd))
    : Promise.resolve({})
  const [claudeSettings, globalMcpConfig, trustedProjectMcpConfig, miniCodeSettings] =
    await Promise.all([
      readSettingsFile(CLAUDE_SETTINGS_PATH),
      readMcpConfigFile(MINI_CODE_MCP_PATH),
      projectMcpConfig,
      readSettingsFile(MINI_CODE_SETTINGS_PATH),
    ])
  return mergeSettings(
    mergeSettings(
      mergeSettings(claudeSettings, { mcpServers: globalMcpConfig }),
      { mcpServers: trustedProjectMcpConfig },
    ),
    miniCodeSettings,
  )
}

export async function saveMiniCodeSettings(
  updates: MiniCodeSettings,
): Promise<void> {
  await mkdir(MINI_CODE_DIR, { recursive: true })
  const existing = await readSettingsFile(MINI_CODE_SETTINGS_PATH)
  const next = mergeSettings(existing, updates)
  await writeFile(
    MINI_CODE_SETTINGS_PATH,
    `${JSON.stringify(next, null, 2)}\n`,
    'utf8',
  )
}

function parsePositiveInt(value: unknown): number | undefined {
  if (value === undefined || value === null || String(value).trim() === '') {
    return undefined
  }
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined
  }
  return Math.floor(parsed)
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') {
      return true
    }
    if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') {
      return false
    }
  }
  return undefined
}

function parseProvider(value: unknown): ModelProvider {
  const normalized = String(value ?? 'anthropic').trim().toLowerCase()
  if (normalized === '' || normalized === 'anthropic') {
    return 'anthropic'
  }
  if (normalized === 'openai-compatible') {
    return 'openai-compatible'
  }
  throw new Error(
    `Unsupported provider "${normalized}". Expected "anthropic" or "openai-compatible".`,
  )
}

export function resolveRuntimeConfig(
  effectiveSettings: MiniCodeSettings,
  processEnv: NodeJS.ProcessEnv = process.env,
): RuntimeConfig {
  const env = {
    ...(effectiveSettings.env ?? {}),
    ...processEnv,
  }

  const provider = parseProvider(
    processEnv.MINI_CODE_PROVIDER ??
      effectiveSettings.provider ??
      env.MINI_CODE_PROVIDER,
  )

  const model =
    String(processEnv.MINI_CODE_MODEL ?? '').trim() ||
    String(effectiveSettings.model ?? '').trim() ||
    String(
      provider === 'openai-compatible'
        ? (env.OPENAI_MODEL ?? '')
        : (env.ANTHROPIC_MODEL ?? ''),
    ).trim()

  const baseUrl =
    provider === 'openai-compatible'
      ? String(processEnv.OPENAI_BASE_URL ?? '').trim() ||
        String(effectiveSettings.baseUrl ?? '').trim() ||
        String(effectiveSettings.env?.OPENAI_BASE_URL ?? '').trim() ||
        'https://api.openai.com/v1'
      : String(processEnv.ANTHROPIC_BASE_URL ?? '').trim() ||
        String(effectiveSettings.baseUrl ?? '').trim() ||
        String(effectiveSettings.env?.ANTHROPIC_BASE_URL ?? '').trim() ||
        'https://api.anthropic.com'

  const authToken =
    String(
      provider === 'openai-compatible'
        ? (env.OPENAI_AUTH_TOKEN ?? '')
        : (env.ANTHROPIC_AUTH_TOKEN ?? ''),
    ).trim() || undefined
  const apiKey =
    String(
      provider === 'openai-compatible'
        ? (env.OPENAI_API_KEY ?? '')
        : (env.ANTHROPIC_API_KEY ?? ''),
    ).trim() || undefined

  const modelConfig = effectiveSettings.models?.[model]
  const contextWindow = parsePositiveInt(
    processEnv.MINI_CODE_CONTEXT_WINDOW ??
      modelConfig?.contextWindow ??
      effectiveSettings.contextWindow ??
      env.MINI_CODE_CONTEXT_WINDOW,
  )
  const maxOutputTokens = parsePositiveInt(
    processEnv.MINI_CODE_MAX_OUTPUT_TOKENS ??
      modelConfig?.maxOutputTokens ??
      effectiveSettings.maxOutputTokens ??
      env.MINI_CODE_MAX_OUTPUT_TOKENS,
  )
  const supportsTools = parseOptionalBoolean(
    processEnv.MINI_CODE_SUPPORTS_TOOLS ??
      modelConfig?.supportsTools ??
      effectiveSettings.supportsTools ??
      env.MINI_CODE_SUPPORTS_TOOLS,
  )

  if (!model) {
    throw new Error(
      provider === 'openai-compatible'
        ? `No model configured. Set ~/.mini-code/settings.json or env.OPENAI_MODEL.`
        : `No model configured. Set ~/.mini-code/settings.json or env.ANTHROPIC_MODEL.`,
    )
  }

  if (!authToken && !apiKey) {
    throw new Error(
      provider === 'openai-compatible'
        ? `No auth configured. Set OPENAI_API_KEY or OPENAI_AUTH_TOKEN in ~/.mini-code/settings.json or process env.`
        : `No auth configured. Set ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY in ~/.mini-code/settings.json or process env.`,
    )
  }

  return {
    provider,
    model,
    baseUrl,
    authToken,
    apiKey,
    contextWindow,
    maxOutputTokens,
    supportsTools,
    mcpServers: effectiveSettings.mcpServers ?? {},
    sourceSummary: `config: ${MINI_CODE_SETTINGS_PATH} > ${CLAUDE_SETTINGS_PATH}${
      shouldLoadProjectMcpConfig(processEnv) ? ' > project .mcp.json' : ''
    } > process.env`,
  }
}

export async function loadRuntimeConfig(): Promise<RuntimeConfig> {
  const effectiveSettings = await loadEffectiveSettings()
  return resolveRuntimeConfig(effectiveSettings, process.env)
}
