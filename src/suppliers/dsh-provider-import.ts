import { createHash, randomUUID } from 'node:crypto'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface ConfigurableDshProvider {
  provider: string
  displayName: string
  settingsNs: string
  settingsPath: readonly string[]
  declared?: boolean
  defaultBaseURL?: string
}

interface SettingsDescriptor {
  ns: string
  value: unknown
}

export interface DshProviderImportCandidate {
  provider: string
  name: string
  supplierId: string
  base: string
  models: Array<{ id: string; name?: string; context_length: number }>
  alreadyAdded: boolean
  idConflict: boolean
}

export interface SupplierConfigEntry {
  id: string
  name: string
  priority: number
  apiKeyHint: string
  base: string
  probeModel: string
  fallbackModels: Array<{ id: string; name?: string; context_length: number }>
  responsesOnly: true
  modelsHttpFailure: 'cache-fallback'
  modelsExceptionFailure: 'cache-fallback'
  emptyModels: 'cache-fallback'
  probeResponsesSuccess: '2xx'
  probeResponsesUnauthorized: 'verification'
  probeResponsesOtherError: 'verification'
  probeResponsesClientError: 'model'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nestedValue(root: unknown, path: readonly string[]): unknown {
  let current = root
  for (const key of path) {
    if (!isRecord(current)) return undefined
    current = current[key]
  }
  return current
}

/** Normalize an http(s) endpoint; reject credentials, query and fragments. */
export function normalizedEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  try {
    const url = new URL(value.trim())
    if ((url.protocol !== 'http:' && url.protocol !== 'https:')
      || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
    return url.href.replace(/\/+$/, '')
  } catch {
    return undefined
  }
}

function supplierIdFor(provider: string): string {
  const slug = provider.toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 46)
  const digest = createHash('sha256').update(provider).digest('hex').slice(0, 10)
  return `dsh-${slug || 'provider'}-${digest}`
}

function contextLengthK(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return 300
  return Math.min(300, Math.max(1, Math.ceil(value / 1000)))
}

/** Map only the public, routable fields of a configured custom DSH provider. */
export function dshProviderImportCandidates(
  directory: readonly ConfigurableDshProvider[],
  descriptors: readonly SettingsDescriptor[],
  configuredSupplierIds: ReadonlySet<string>,
  loadedSupplierIds: ReadonlySet<string>,
): DshProviderImportCandidate[] {
  const candidates: DshProviderImportCandidate[] = []
  for (const entry of directory) {
    if (entry.declared !== true) continue
    const descriptor = descriptors.find((item) => item.ns === entry.settingsNs)
    const profile = nestedValue(descriptor?.value, entry.settingsPath)
    if (!isRecord(profile) || profile.api !== 'openai-responses') continue

    const baseURL = normalizedEndpoint(profile.baseURL ?? entry.defaultBaseURL)
    if (baseURL === undefined) continue
    if (!Array.isArray(profile.models) || profile.models.length === 0) continue

    const models: DshProviderImportCandidate['models'] = []
    const seenModels = new Set<string>()
    for (const rawModel of profile.models) {
      if (!isRecord(rawModel) || typeof rawModel.id !== 'string') continue
      const id = rawModel.id.trim()
      if (id === '' || seenModels.has(id)) continue
      seenModels.add(id)
      models.push({
        id,
        ...(typeof rawModel.name === 'string' && rawModel.name.trim() !== '' ? { name: rawModel.name.trim() } : {}),
        context_length: contextLengthK(rawModel.contextWindow),
      })
    }
    if (models.length === 0) continue

    const supplierId = supplierIdFor(entry.provider)
    candidates.push({
      provider: entry.provider,
      name: entry.displayName || entry.provider,
      supplierId,
      base: baseURL,
      models,
      alreadyAdded: configuredSupplierIds.has(supplierId),
      idConflict: !configuredSupplierIds.has(supplierId) && loadedSupplierIds.has(supplierId),
    })
  }
  return candidates.sort((left, right) => left.name.localeCompare(right.name))
}

/**
 * Build the providers.json entry. `baseOverride` lets the user correct the API
 * address in the dialog before importing; it is already validated upstream.
 */
export function supplierEntryFor(
  candidate: DshProviderImportCandidate,
  baseOverride?: string,
): SupplierConfigEntry {
  const models = candidate.models.map((model) => ({ ...model }))
  return {
    id: candidate.supplierId,
    name: candidate.name,
    priority: 50,
    apiKeyHint: '重启 DSH Web 后，在供应商详情中添加 API key。',
    base: normalizedEndpoint(baseOverride ?? candidate.base) ?? candidate.base,
    probeModel: models[0]!.id,
    fallbackModels: models,
    responsesOnly: true,
    modelsHttpFailure: 'cache-fallback',
    modelsExceptionFailure: 'cache-fallback',
    emptyModels: 'cache-fallback',
    probeResponsesSuccess: '2xx',
    probeResponsesUnauthorized: 'verification',
    probeResponsesOtherError: 'verification',
    probeResponsesClientError: 'model',
  }
}

let writeQueue: Promise<void> = Promise.resolve()

/** Append without replacing user edits; serialize concurrent writes and rename atomically. */
export function appendSupplierEntry(filePath: string, entry: SupplierConfigEntry): Promise<void> {
  const operation = writeQueue.then(async () => {
    let config: { version: number; providers: unknown[] }
    try {
      const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'))
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.providers)) {
        throw new Error('invalid provider config shape')
      }
      config = { ...parsed, version: 1, providers: parsed.providers } as { version: number; providers: unknown[] }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      config = { version: 1, providers: [] }
    }

    if (config.providers.some((provider) => isRecord(provider) && provider.id === entry.id)) {
      const error = new Error('supplier already exists')
      error.name = 'SupplierAlreadyExistsError'
      throw error
    }

    const temporaryPath = join(dirname(filePath), `.providers-${randomUUID()}.tmp`)
    try {
      await writeFile(temporaryPath, `${JSON.stringify({ ...config, providers: [...config.providers, entry] }, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      })
      await rename(temporaryPath, filePath)
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined)
      throw error
    }
  })
  writeQueue = operation.then(() => undefined, () => undefined)
  return operation
}
