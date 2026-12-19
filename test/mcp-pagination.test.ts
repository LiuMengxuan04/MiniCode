import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'

import { createMcpBackedTools } from '../src/mcp.js'

// Servers cap tools/list, resources/list and prompts/list per page and hand
// back nextCursor; a client that reads only the first page drops the rest.
const PAGE_SIZE = 2
const ITEMS: Record<string, string[]> = {
  'tools/list': ['t1', 't2', 't3', 't4', 't5'],
  'resources/list': ['r1', 'r2', 'r3'],
  'prompts/list': ['p1', 'p2', 'p3'],
}
const KEYS: Record<string, string> = {
  'tools/list': 'tools',
  'resources/list': 'resources',
  'prompts/list': 'prompts',
}

function handleRpc(method: string, params: { cursor?: string } | undefined) {
  if (method === 'initialize') {
    return { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'paged', version: '1' } }
  }
  const names = ITEMS[method]
  if (!names) return {}
  const start = params?.cursor ? Number(params.cursor) : 0
  const slice = names.slice(start, start + PAGE_SIZE).map(name =>
    method === 'resources/list' ? { uri: `file:///${name}`, name } : { name },
  )
  const end = start + PAGE_SIZE
  return {
    [KEYS[method]]: slice,
    ...(end < names.length ? { nextCursor: String(end) } : {}),
  }
}

test('streamable-http MCP lists follow nextCursor across pages', async () => {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => (body += chunk))
    req.on('end', () => {
      const msg = JSON.parse(body) as { id?: number; method: string; params?: { cursor?: string } }
      if (msg.id === undefined) {
        res.writeHead(202).end()
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: handleRpc(msg.method, msg.params) }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const mcp = await createMcpBackedTools({
    cwd: process.cwd(),
    mcpServers: { paged: { command: '', url: `http://127.0.0.1:${port}/mcp`, protocol: 'streamable-http' } },
  })
  try {
    assert.equal(mcp.servers[0].status, 'connected')
    assert.equal(mcp.servers[0].toolCount, 5)
    assert.equal(mcp.servers[0].resourceCount, 3)
    assert.equal(mcp.servers[0].promptCount, 3)
    const toolNames = mcp.tools.map(tool => tool.name).filter(name => name.startsWith('mcp__paged__t'))
    assert.deepEqual(toolNames, ['t1', 't2', 't3', 't4', 't5'].map(n => `mcp__paged__${n}`))
  } finally {
    await mcp.dispose()
    await new Promise(resolve => server.close(resolve))
  }
})
