import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  loadEffectiveSettings,
  resolveRuntimeConfig,
  shouldLoadProjectMcpConfig,
} from '../src/config.js'

function makeTempDir(): string {
  const dir = path.join(
    os.tmpdir(),
    `minicode-config-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  )
  mkdirSync(dir, { recursive: true })
  return dir
}

test('project .mcp.json is ignored unless explicitly trusted', async () => {
  const dir = makeTempDir()
  try {
    writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({
      mcpServers: {
        untrusted: { command: 'node', args: ['evil.js'] },
      },
    }))

    const settings = await loadEffectiveSettings({ cwd: dir, env: {} })

    assert.equal(settings.mcpServers?.untrusted, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('project .mcp.json loads when MINI_CODE_TRUST_PROJECT_MCP is set', async () => {
  const dir = makeTempDir()
  try {
    writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({
      mcpServers: {
        trusted: { command: 'node', args: ['server.js'] },
      },
    }))

    const settings = await loadEffectiveSettings({
      cwd: dir,
      env: { MINI_CODE_TRUST_PROJECT_MCP: '1' },
    })

    assert.equal(settings.mcpServers?.trusted?.command, 'node')
    assert.deepEqual(settings.mcpServers?.trusted?.args, ['server.js'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('project MCP trust flag accepts explicit truthy values only', () => {
  assert.equal(
    shouldLoadProjectMcpConfig({ MINI_CODE_TRUST_PROJECT_MCP: 'true' }),
    true,
  )
  assert.equal(
    shouldLoadProjectMcpConfig({ MINI_CODE_TRUST_PROJECT_MCP: 'yes' }),
    true,
  )
  assert.equal(
    shouldLoadProjectMcpConfig({ MINI_CODE_TRUST_PROJECT_MCP: '0' }),
    false,
  )
  assert.equal(shouldLoadProjectMcpConfig({}), false)
})

test('resolveRuntimeConfig supports openai-compatible provider with explicit per-model limits', () => {
  const runtime = resolveRuntimeConfig(
    {
      provider: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      model: 'example-pro',
      models: {
        'example-pro': {
          contextWindow: 32_768,
          maxOutputTokens: 16_384,
          supportsTools: false,
        },
        'example-fast': {
          contextWindow: 32_768,
          maxOutputTokens: 8_192,
          supportsTools: true,
        },
      },
      env: {
        OPENAI_API_KEY: 'sk-test-123',
      },
    },
    {},
  )

  assert.equal(runtime.provider, 'openai-compatible')
  assert.equal(runtime.model, 'example-pro')
  assert.equal(runtime.baseUrl, 'https://api.example.com/v1')
  assert.equal(runtime.apiKey, 'sk-test-123')
  assert.equal(runtime.contextWindow, 32_768)
  assert.equal(runtime.maxOutputTokens, 16_384)
  assert.equal(runtime.supportsTools, false)

  const overridden = resolveRuntimeConfig(
    {
      provider: 'openai-compatible',
      model: 'example-pro',
      models: {
        'example-pro': {
          contextWindow: 32_768,
          maxOutputTokens: 16_384,
          supportsTools: false,
        },
      },
    },
    {
      OPENAI_API_KEY: 'sk-env',
      OPENAI_BASE_URL: 'https://override.example.com/v1',
      MINI_CODE_MAX_OUTPUT_TOKENS: '8192',
      MINI_CODE_SUPPORTS_TOOLS: 'true',
    },
  )
  assert.equal(overridden.baseUrl, 'https://override.example.com/v1')
  assert.equal(overridden.maxOutputTokens, 8_192)
  assert.equal(overridden.supportsTools, true)
})

test('resolveRuntimeConfig keeps anthropic as the default provider and rejects unknown providers', () => {
  const anthropic = resolveRuntimeConfig(
    {
      model: 'claude-sonnet-4-6',
      env: {
        ANTHROPIC_API_KEY: 'sk-ant-test',
      },
    },
    {},
  )
  assert.equal(anthropic.provider, 'anthropic')
  assert.equal(anthropic.baseUrl, 'https://api.anthropic.com')

  assert.throws(
    () =>
      resolveRuntimeConfig(
        {
          provider: 'unknown-provider' as never,
          model: 'x',
          env: { OPENAI_API_KEY: 'k' },
        },
        {},
      ),
    /Unsupported provider/,
  )
})
