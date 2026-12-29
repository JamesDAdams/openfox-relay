import { describe, expect, it, vi } from 'vitest'
import { deactivate, register } from './index.js'
import type { PluginContext, PluginHookEvent, PluginRegistry } from './types.js'

function createRegistry() {
  const hooks: string[] = []
  const rpcs: string[] = []
  const schema: unknown[] = []
  const context: PluginContext = {
    id: 'openfox-relay',
    version: '0.1.0',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: { get: () => undefined, set: vi.fn() },
    settings: () => ({}),
    notify: vi.fn(),
    publish: vi.fn(),
  }
  const registry: PluginRegistry = {
    context,
    registerHook: (event: PluginHookEvent) => {
      hooks.push(event)
    },
    registerSettings: (s) => {
      schema.push(...s.fields)
    },
    registerUiAction: vi.fn(),
    registerUiPanel: vi.fn(),
    registerRpc: (method) => {
      rpcs.push(method)
    },
  }
  return { registry, hooks, rpcs, schema }
}

describe('plugin entry', () => {
  it('registers the interaction hooks, settings fields and RPCs', () => {
    const { registry, hooks, rpcs, schema } = createRegistry()
    register(registry)
    expect(hooks).toEqual([
      'session.created',
      'user.question',
      'user.question.resolved',
      'user.confirmation',
      'user.confirmation.resolved',
      'workflow.execution.changed',
      'message.created',
    ])
    expect(rpcs).toContain('relay.checkStatus')
    expect(rpcs).toContain('relay.status')
    expect(rpcs).toContain('relay.pairCodeStatus')
    expect(rpcs).toContain('relay.newPairCode')
    expect(rpcs).toContain('relay.test')
    expect(schema.length).toBeGreaterThan(5)
    deactivate()
  })

  it('can be deactivated cleanly', () => {
    const { registry } = createRegistry()
    register(registry)
    expect(() => deactivate()).not.toThrow()
  })
})
