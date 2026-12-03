import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ensureResponsesRuntime, listSupplierBundles } from './runtime-installer.ts'

async function scratch(prefix: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), prefix))
}

async function fixture(profileDir: string, relative: string, content: string): Promise<string> {
  const target = join(profileDir, relative)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content)
  return target
}

test('installs the runtime template when the profile has no supplier js', async () => {
  const dir = await scratch('dsh-router-runtime-empty-')
  try {
    const first = await ensureResponsesRuntime(dir)
    assert.deepEqual(first.state, 'installed')
    assert.deepEqual(first.path, join(dir, 'suppliers', 'providers.js'))

    const bundle = await stat(join(dir, 'suppliers', 'providers.js'))
    assert.deepEqual(bundle.mode & 0o777, 0o600)
    const source = await readFile(join(dir, 'suppliers', 'providers.js'), 'utf8')
    assert.ok(source.includes('responsesOnly'), '运行时必须认 responsesOnly')
    assert.ok(source.includes("kind: 'dsh-supplier-bundle'"))
    const packageJson = await readFile(join(dir, 'suppliers', 'package.json'), 'utf8')
    assert.deepEqual((JSON.parse(packageJson) as { type: string }).type, 'module')

    // 第二次导入不能重写，也不能报错
    const second = await ensureResponsesRuntime(dir)
    assert.deepEqual(second.state, 'already-supported')
    assert.deepEqual(await listSupplierBundles(dir), ['providers.js'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('leaves an unsupported user bundle alone and only reports it', async () => {
  const dir = await scratch('dsh-router-runtime-legacy-')
  let legacy = ''
  try {
    legacy = await fixture(dir, join('suppliers', 'legacy-supplier.js'),
      "export default { id: 'legacy', name: 'legacy', create: () => ({}) }\n")
    const original = await readFile(legacy, 'utf8')

    const outcome = await ensureResponsesRuntime(dir)
    assert.deepEqual(outcome.state, 'existing-bundle')
    assert.match(outcome.note ?? '', /legacy-supplier\.js/)
    assert.match(outcome.note ?? '', /不支持原生 Responses/)
    // 用户的文件一个字节都不能变，也不能多出 providers.js
    assert.deepEqual(await readFile(legacy, 'utf8'), original)
    assert.deepEqual(await listSupplierBundles(dir), [])
    const { existsSync } = await import('node:fs')
    assert.ok(!existsSync(join(dir, 'suppliers', 'providers.js')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('does nothing when a supporting bundle is already present', async () => {
  const dir = await scratch('dsh-router-runtime-ok-')
  try {
    await fixture(dir, join('suppliers', 'providers.js'), "export default {}\n// spec.responsesOnly\n")
    const original = await readFile(join(dir, 'suppliers', 'providers.js'), 'utf8')
    const outcome = await ensureResponsesRuntime(dir)
    assert.deepEqual(outcome.state, 'already-supported')
    assert.deepEqual(await readFile(join(dir, 'suppliers', 'providers.js'), 'utf8'), original)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('creates the suppliers directory when the profile has none at all', async () => {
  const dir = await scratch('dsh-router-runtime-none-')
  try {
    const outcome = await ensureResponsesRuntime(dir)
    assert.deepEqual(outcome.state, 'installed')
    assert.deepEqual(await listSupplierBundles(dir), ['providers.js'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('refuses to install into a directory whose package.json is not an ESM module', async () => {
  const dir = await scratch('dsh-router-runtime-pkgjson-')
  try {
    await fixture(dir, join('suppliers', 'package.json'), '{ "type": "commonjs" }')
    const outcome = await ensureResponsesRuntime(dir)
    assert.deepEqual(outcome.state, 'failed')
    assert.match(outcome.note ?? '', /"type": "module"/)
    // 拒绝时必须什么都没写
    const { existsSync } = await import('node:fs')
    assert.ok(!existsSync(join(dir, 'suppliers', 'providers.js')))
    assert.deepEqual(await readFile(join(dir, 'suppliers', 'package.json'), 'utf8'), '{ "type": "commonjs" }')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})