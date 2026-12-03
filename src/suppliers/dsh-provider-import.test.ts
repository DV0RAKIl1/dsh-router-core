import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendSupplierEntry,
  dshProviderImportCandidates,
  normalizedEndpoint,
  supplierEntryFor,
  type ConfigurableDshProvider,
} from './dsh-provider-import.ts'

const directory: ConfigurableDshProvider[] = [
  {
    provider: 'Acme.Provider',
    displayName: 'Acme Responses',
    settingsNs: 'llm',
    settingsPath: ['providers', 'Acme.Provider'],
    declared: true,
  },
  {
    provider: 'chat-only',
    displayName: 'Chat only',
    settingsNs: 'llm',
    settingsPath: ['providers', 'chat-only'],
    declared: true,
  },
  {
    provider: 'catalog-route',
    displayName: 'Catalog',
    settingsNs: 'llm',
    settingsPath: ['providers', 'catalog-route'],
    declared: false,
  },
]

function descriptors(): Array<{ ns: string; value: unknown }> {
  return [{
    ns: 'llm',
    value: {
      providers: {
        'Acme.Provider': {
          api: 'openai-responses',
          baseURL: 'https://api.example.test/v1///',
          apiKeyEnv: 'SECRET_MUST_NOT_LEAK',
          models: [
            { id: 'model-a', name: 'Model A', contextWindow: 128001 },
            { id: 'model-a', contextWindow: 99 },
            { id: 'model-b', contextWindow: 0 },
          ],
        },
        'chat-only': {
          api: 'openai-completions',
          baseURL: 'https://chat.example.test/v1',
          models: [{ id: 'chat-model' }],
        },
        'catalog-route': {
          api: 'openai-responses',
          baseURL: 'https://catalog.example.test/v1',
          models: [{ id: 'catalog-model' }],
        },
      },
    },
  }]
}

test('maps only declared native Responses providers with normalized public fields', () => {
  const candidates = dshProviderImportCandidates(directory, descriptors(), new Set(), new Set())
  assert.equal(candidates.length, 1)
  assert.deepEqual(candidates[0], {
    provider: 'Acme.Provider',
    name: 'Acme Responses',
    supplierId: 'dsh-acme-provider-3084129f43',
    base: 'https://api.example.test/v1',
    models: [
      { id: 'model-a', name: 'Model A', context_length: 129 },
      { id: 'model-b', context_length: 300 },
    ],
    alreadyAdded: false,
    idConflict: false,
  })
  const entry = supplierEntryFor(candidates[0]!)
  assert.equal(entry.responsesOnly, true)
  assert.equal('chatBridge' in entry, false)
  assert.equal('apiKeyEnv' in entry, false)
  assert.equal(entry.probeModel, 'model-a')
})

test('marks configured and loaded ID conflicts', () => {
  const configured = dshProviderImportCandidates(directory, descriptors(), new Set(['dsh-acme-provider-3084129f43']), new Set())
  assert.equal(configured[0]?.alreadyAdded, true)
  const loaded = dshProviderImportCandidates(directory, descriptors(), new Set(), new Set(['dsh-acme-provider-3084129f43']))
  assert.equal(loaded[0]?.idConflict, true)
  // 用户早就自己按名字配过同一个供应商时,也必须是「已添加」——否则导入完会多出一个
  // 指向同一端点的重复供应商。
  const handConfigured = dshProviderImportCandidates(directory, descriptors(), new Set(['Acme.Provider']), new Set())
  assert.equal(handConfigured[0]?.alreadyAdded, true)
  assert.equal(handConfigured[0]?.idConflict, false)
})

test('appends atomically while preserving unknown top-level config fields', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-router-import-'))
  const path = join(dir, 'providers.json')
  try {
    await writeFile(path, JSON.stringify({ version: 1, customTopLevel: { keep: true }, providers: [{ id: 'existing' }] }))
    const candidate = dshProviderImportCandidates(directory, descriptors(), new Set(), new Set())[0]!
    await appendSupplierEntry(path, supplierEntryFor(candidate))
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { customTopLevel: { keep: boolean }; providers: Array<Record<string, unknown>> }
    assert.deepEqual(parsed.customTopLevel, { keep: true })
    assert.equal(parsed.providers.length, 2)
    assert.equal(parsed.providers[1]?.responsesOnly, true)
    assert.equal('apiKeyEnv' in (parsed.providers[1] ?? {}), false)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    await assert.rejects(() => appendSupplierEntry(path, supplierEntryFor(candidate)), { name: 'SupplierAlreadyExistsError' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('accepts an edited API address and rejects unsafe endpoints', () => {
  const candidate = dshProviderImportCandidates(directory, descriptors(), new Set(), new Set())[0]!
  assert.equal(supplierEntryFor(candidate, 'https://override.example.test/v2/').base, 'https://override.example.test/v2')
  assert.equal(supplierEntryFor(candidate).base, candidate.base)
  assert.equal(normalizedEndpoint('https://override.example.test/v2'), 'https://override.example.test/v2')
  assert.equal(normalizedEndpoint(' https://override.example.test/v2/// '), 'https://override.example.test/v2')
  for (const invalid of [
    'ftp://override.example.test/v1',
    'https://user:secret@override.example.test/v1',
    'https://override.example.test/v1?apiKey=leak',
    'https://override.example.test/v1#fragment',
    'not a url',
    '',
  ]) {
    assert.equal(normalizedEndpoint(invalid), undefined, invalid)
  }
})
