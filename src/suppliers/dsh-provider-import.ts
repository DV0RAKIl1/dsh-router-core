import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readProviderConfig, writeProviderConfig } from './provider-config.ts'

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
    // 「已添加」有两条来源:生成出来的 dsh-* id 撞上了,或者用户早就自己按名字配过
    // 同一个供应商(比如手里这份配置里的 kris / rrx)。后者如果还当成可导入,导入完
    // 就会多出第二个指向同一端点的供应商,面板上看着像重复配置。
    const configuredAsProvider = configuredSupplierIds.has(entry.provider)
    const alreadyAdded = configuredAsProvider || configuredSupplierIds.has(supplierId)
    candidates.push({
      provider: entry.provider,
      name: entry.displayName || entry.provider,
      supplierId,
      base: baseURL,
      models,
      alreadyAdded,
      idConflict: !alreadyAdded && loadedSupplierIds.has(supplierId),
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

/** Append without replacing user edits; serialized and atomic (see provider-config). */
export async function appendSupplierEntry(filePath: string, entry: SupplierConfigEntry): Promise<void> {
  const config = await readProviderConfig(filePath)
  if (config.providers.some((provider) => isRecord(provider) && provider.id === entry.id)) {
    const error = new Error('supplier already exists')
    error.name = 'SupplierAlreadyExistsError'
    throw error
  }
  await writeProviderConfig(filePath, { ...config, providers: [...config.providers, entry] })
}
