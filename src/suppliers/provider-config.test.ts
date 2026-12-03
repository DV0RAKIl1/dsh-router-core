import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listProviderEntries, updateProviderBase } from './provider-config.ts'

function fixturePath(dir: string): string {
  return join(dir, 'providers.json')
}

test('lists configured entries without leaking anything but id/name/base', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-router-provider-config-'))
  const path = fixturePath(dir)
  try {
    await writeFile(path, JSON.stringify({
      version: 1,
      customTopLevel: { keep: true },
      providers: [
        { id: 'kris', name: 'krisphyn', base: 'https://api.krisphyn.cc/v1', headers: { 'x-secret': 'nope' } },
        { id: 'no-base' },
        'not-an-object',
      ],
    }))
    assert.deepEqual(await listProviderEntries(path), [
      { id: 'kris', name: 'krisphyn', base: 'https://api.krisphyn.cc/v1' },
      { id: 'no-base' },
    ])
    const empty = await mkdtemp(join(tmpdir(), 'dsh-router-empty-'))
    assert.deepEqual((await listProviderEntries(fixturePath(empty))).length, 0)
    await rm(empty, { recursive: true, force: true })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('updates only the base of the named supplier and keeps everything else', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-router-provider-config-'))
  const path = fixturePath(dir)
  try {
    await writeFile(path, JSON.stringify({
      version: 1,
      customTopLevel: { keep: true },
      providers: [
        { id: 'kris', name: 'krisphyn', base: 'https://api.krisphyn.cc/v1', probeModel: 'gpt-6-luna', extra: 1 },
        { id: 'bb', base: 'https://www.bb-api.com/v1' },
      ],
    }))
    assert.equal(await updateProviderBase(path, 'kris', 'https://api.krisphyn.cc/v2'), 'https://api.krisphyn.cc/v2')
    const parsed = JSON.parse(await readFile(path, 'utf8')) as {
      customTopLevel: { keep: boolean }
      providers: Array<Record<string, unknown>>
    }
    assert.deepEqual(parsed.customTopLevel, { keep: true })
    assert.equal(parsed.providers.length, 2)
    assert.deepEqual(parsed.providers[0], {
      id: 'kris', name: 'krisphyn', base: 'https://api.krisphyn.cc/v2', probeModel: 'gpt-6-luna', extra: 1,
    })
    assert.deepEqual(parsed.providers[1], { id: 'bb', base: 'https://www.bb-api.com/v1' })
    assert.equal((await stat(path)).mode & 0o777, 0o600)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('rejects an unknown supplier without touching the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-router-provider-config-'))
  const path = fixturePath(dir)
  const original = JSON.stringify({ version: 1, providers: [{ id: 'kris', base: 'https://a.test' }] })
  await writeFile(path, original)
  try {
    await assert.rejects(() => updateProviderBase(path, 'missing', 'https://b.test'), { name: 'SupplierNotFoundError' })
    assert.equal(await readFile(path, 'utf8'), original)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('serializes two concurrent updates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-router-provider-config-'))
  const path = fixturePath(dir)
  await writeFile(path, JSON.stringify({ version: 1, providers: [{ id: 'kris', base: 'https://a.test' }] }))
  try {
    await Promise.all([
      updateProviderBase(path, 'kris', 'https://one.test'),
      updateProviderBase(path, 'kris', 'https://two.test'),
    ])
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { providers: Array<{ base: string }> }
    assert.ok(['https://one.test', 'https://two.test'].includes(parsed.providers[0]!.base))
    assert.equal(parsed.providers.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})