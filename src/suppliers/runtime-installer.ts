/**
 * profile 的 `suppliers/` 运行时（`dsh-supplier-bundle`）落地层。
 *
 * 为什么需要这一层：导入出来的条目带 `responsesOnly: true`，而认这个标记的运行时
 * 是一个供应商 bundle（`providers.js`），它必须躺在 profile 的 `suppliers/` 目录里、
 * 和 `providers.json` 放一起才能被 loader 扫到（见 src/suppliers/loader.ts 顶部注释：
 * 只扫「用户目录」和「插件页的行」两条路，扫包内目录那条路已经删了）。
 *
 * 规则（保守到只做一件安全的事）：
 *   - 目录里没有任何 `*.js`            → 落一份模板（providers.js + package.json）
 *   - 已有某个 `*.js` 认 responsesOnly  → 什么都不做
 *   - 有 `*.js` 但没有一个认            → 不动用户的文件，只回一条提示
 *
 * 后两种都绝不改写已有文件：那份是用户自己的实现，里面有插件作者看不见的逻辑。
 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { RESPONSES_RUNTIME_PACKAGE_JSON, RESPONSES_RUNTIME_SOURCE } from './responses-runtime.ts'

export type RuntimeState = 'installed' | 'already-supported' | 'existing-bundle' | 'failed'

export interface RuntimeOutcome {
  state: RuntimeState
  /** 新写入的运行时文件路径；只有 installed 时有。 */
  path?: string
  /** 给面板/日志看的一句话说明。 */
  note?: string
}

const BUNDLE_FILE = 'providers.js'
const PACKAGE_FILE = 'package.json'
/** providers.js 里出现这个标记才说明它认原生 Responses 直连。 */
const SUPPORT_MARKER = 'responsesOnly'

export function suppliersDirOf(profileDir: string): string {
  return join(profileDir, 'suppliers')
}

/** 供测试与路由共用：目录里是否已有认 responsesOnly 的供应商 js。 */
export async function listSupplierBundles(profileDir: string): Promise<string[]> {
  let names: string[]
  try {
    names = (await readdir(suppliersDirOf(profileDir))).filter((name) => name.endsWith('.js'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return []
  }
  const supported: string[] = []
  for (const name of names.sort()) {
    try {
      if ((await readFile(join(suppliersDirOf(profileDir), name), 'utf8')).includes(SUPPORT_MARKER)) supported.push(name)
    } catch {
      // 单个文件读不了不影响判断，继续看下一个
    }
  }
  return supported
}

/** 缺运行时就落一份通用模板；已有实现一律不动。 */
export async function ensureResponsesRuntime(profileDir: string): Promise<RuntimeOutcome> {
  const dir = suppliersDirOf(profileDir)
  const supported = await listSupplierBundles(profileDir).catch(() => [])
  if (supported.length > 0) {
    return { state: 'already-supported', note: `运行时已支持：${supported[0]}` }
  }

  let names: string[] = []
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith('.js'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return await installTemplate(dir)
    return { state: 'failed', note: `读取 ${dir} 失败：${(error as Error).message}` }
  }

  if (names.length > 0) {
    return {
      state: 'existing-bundle',
      note: `suppliers/ 里已有 ${names.sort().join('、')}，但它不支持原生 Responses 直连；请用通用版替换后再重启。`,
    }
  }
  return await installTemplate(dir)
}

/** 只有「一个 js 都没有」时才走到这里，所以两个文件都用 `wx`：绝不覆盖任何东西。 */
async function installTemplate(dir: string): Promise<RuntimeOutcome> {
  const packageTarget = join(dir, PACKAGE_FILE)
  // 先确认 module 类型再落文件：否则留下一个解析不出来的半成品（providers.js 会被当 CJS）。
  let mustWritePackageJson = false
  try {
    const parsed: unknown = JSON.parse(await readFile(packageTarget, 'utf8'))
    const isModule = parsed !== null && typeof parsed === 'object' && (parsed as { type?: unknown }).type === 'module'
    if (!isModule) return { state: 'failed', note: `${packageTarget} 已存在但没有 "type": "module"，请先手工加上。` }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') mustWritePackageJson = true
    else return { state: 'failed', note: `${packageTarget} 已存在且不是合法 JSON，请先手工修正。` }
  }

  try {
    await mkdir(dir, { recursive: true })
    const target = join(dir, BUNDLE_FILE)
    await writeFile(target, RESPONSES_RUNTIME_SOURCE, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    if (mustWritePackageJson) {
      await writeFile(packageTarget, RESPONSES_RUNTIME_PACKAGE_JSON, { encoding: 'utf8', flag: 'wx', mode: 0o644 })
    }
    return { state: 'installed', path: target, note: `已补齐运行时：${target}` }
  } catch (error) {
    return { state: 'failed', note: `写入运行时失败：${(error as Error).message}` }
  }
}