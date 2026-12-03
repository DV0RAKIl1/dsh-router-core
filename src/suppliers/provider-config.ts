/**
 * profile 的 `suppliers/providers.json` 读写层。
 *
 * 这个文件是**用户自己的配置**（里面可能有插件作者不认识的新字段），所以读写
 * 只允许两类动作：读出来、按原样合并后写回。任何「先清空再写」的实现都会在用户
 * 下次编辑时把别人的字段弄丢。
 *
 * 并发写串行化在这里做：`appendSupplierEntry`（导入）与 `updateSupplierBase`
 * （改 API 地址）都要动同一个文件，必须共用一条队列。
 */
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

export interface ProviderConfig {
  version: number
  providers: unknown[]
  [key: string]: unknown
}

export interface ProviderBaseEntry {
  id: string
  name?: string
  base?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 读取配置；文件不存在时返回空配置（第一次导入前没有这个文件是正常的）。 */
export async function readProviderConfig(filePath: string): Promise<ProviderConfig> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { version: 1, providers: [] }
  }
  const parsed: unknown = JSON.parse(raw)
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.providers)) {
    throw new Error('invalid provider config shape')
  }
  return parsed as unknown as ProviderConfig
}

let writeQueue: Promise<void> = Promise.resolve()

/** 原子写回：临时文件 + rename，0600，且把并发的两次写串行化。 */
export async function writeProviderConfig(filePath: string, config: ProviderConfig): Promise<void> {
  const operation = writeQueue.then(async () => {
    const temporaryPath = join(dirname(filePath), `.providers-${randomUUID()}.tmp`)
    try {
      await writeFile(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, {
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

/** 已配置供应商的 id 与显示名，供面板按 id 回查（不含任何 key）。 */
export async function listProviderEntries(filePath: string): Promise<ProviderBaseEntry[]> {
  const config = await readProviderConfig(filePath)
  return config.providers.flatMap((provider) => {
    if (!isRecord(provider) || typeof provider.id !== 'string') return []
    const entry: ProviderBaseEntry = { id: provider.id }
    if (typeof provider.name === 'string' && provider.name !== '') entry.name = provider.name
    if (typeof provider.base === 'string' && provider.base !== '') entry.base = provider.base
    return [entry]
  })
}

/** 只改一个供应商的 `base`，其它字段与其它供应商一律原样保留。 */
export async function updateProviderBase(filePath: string, id: string, base: string): Promise<string> {
  const config = await readProviderConfig(filePath)
  const provider = config.providers.find((item) => isRecord(item) && item.id === id)
  if (!isRecord(provider)) {
    const error = new Error('supplier not found')
    error.name = 'SupplierNotFoundError'
    throw error
  }
  await writeProviderConfig(filePath, {
    ...config,
    providers: config.providers.map((item) => (isRecord(item) && item.id === id ? { ...item, base } : item)),
  })
  return base
}