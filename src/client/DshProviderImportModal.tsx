import { useEffect, useMemo, useState } from 'react'
import { ROUTER_API_BASE } from '../shared.ts'
import { Modal } from './Modal.tsx'

interface ImportableProvider {
  provider: string
  name: string
  supplierId: string
  base: string
  models: Array<{ id: string; name?: string; context_length: number }>
  alreadyAdded: boolean
  idConflict: boolean
}

interface DshProviderImportModalProps {
  onClose: () => void
  onImported: (message: string) => void
}

export function DshProviderImportModal({ onClose, onImported }: DshProviderImportModalProps): JSX.Element {
  const [providers, setProviders] = useState<ImportableProvider[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [importing, setImporting] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [bases, setBases] = useState<Record<string, string>>({})

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const response = await fetch(`${ROUTER_API_BASE}/providers/importable`, { cache: 'no-store' })
        const data = await response.json() as { ok: boolean; providers?: ImportableProvider[]; error?: string }
        if (!response.ok || !data.ok || !Array.isArray(data.providers)) {
          throw new Error(data.error ?? '读取 DSH 模型供应商失败。')
        }
        if (active) setProviders(data.providers)
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : '读取 DSH 模型供应商失败。')
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => { active = false }
  }, [])

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    if (needle === '') return providers
    return providers.filter((provider) =>
      `${provider.name}\n${provider.provider}\n${provider.base}`.toLocaleLowerCase().includes(needle),
    )
  }, [providers, query])

  const baseFor = (provider: ImportableProvider): string => bases[provider.provider] ?? provider.base

  const importProvider = async (provider: ImportableProvider): Promise<void> => {
    if (importing !== null || provider.alreadyAdded || provider.idConflict) return
    setImporting(provider.provider)
    setError('')
    try {
      const response = await fetch(`${ROUTER_API_BASE}/providers/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: provider.provider, base: baseFor(provider) }),
        cache: 'no-store',
      })
      const data = await response.json() as { ok: boolean; error?: string }
      if (!response.ok || !data.ok) throw new Error(data.error ?? '添加供应商失败。')
      onImported(`已添加 ${provider.name}。重启 DSH Web 后生效，随后在供应商详情中添加 API key。`)
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '添加供应商失败。')
    } finally {
      setImporting(null)
    }
  }

  return (
    <Modal title="从 DSH 模型添加供应商" onClose={onClose} className="dshr-importModal">
      <p className="dshr-muted dshr-importHint">
        选择在「模型」设置中配置的原生 Responses 自定义供应商。API 地址可在导入前修改；API key 不会复制，请在重启后添加。
      </p>
      <label className="dshr-importSearchLabel" htmlFor="dshr-import-search">搜索供应商</label>
      <input
        id="dshr-import-search"
        className="dshr-input dshr-importSearch"
        type="search"
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        placeholder="名称、ID 或 API 地址"
        autoFocus
      />
      <div className="dshr-importList" role="list" aria-label="可导入的原生 Responses 自定义供应商">
        {loading ? <div className="dshr-empty">正在读取模型设置…</div> : null}
        {!loading && error === '' && providers.length === 0 ? (
          <div className="dshr-empty">没有可导入的自定义供应商。请先到「模型」设置添加原生 Responses 供应商。</div>
        ) : null}
        {!loading && error === '' && providers.length > 0 && filtered.length === 0 ? (
          <div className="dshr-empty">没有匹配的供应商。</div>
        ) : null}
        {filtered.map((provider) => {
          const disabled = provider.alreadyAdded || provider.idConflict || importing !== null
          const label = provider.alreadyAdded ? '已添加' : provider.idConflict ? 'ID 冲突' : importing === provider.provider ? '正在添加…' : '添加'
          return (
            <div className="dshr-importRow" key={provider.provider} role="listitem">
              <div className="dshr-importInfo">
                <div className="dshr-importName">{provider.name}</div>
                <input
                  className="dshr-input dshr-importEndpoint"
                  type="url"
                  value={baseFor(provider)}
                  onChange={(event) => setBases((current) => ({
                    ...current,
                    [provider.provider]: event.currentTarget.value,
                  }))}
                  aria-label={`API 地址：${provider.name}`}
                />
                <span className="dshr-muted dshr-importModels">{provider.models.length} 个模型 · {provider.provider}</span>
              </div>
              <button
                type="button"
                className={provider.alreadyAdded ? 'dshr-miniButton' : 'dshr-primaryButton dshr-importAction'}
                disabled={disabled}
                aria-label={`${label}：${provider.name}`}
                onClick={() => void importProvider(provider)}
              >
                {label}
              </button>
            </div>
          )
        })}
      </div>
      {error !== '' && <div className="dshr-importError" role="alert">{error}</div>}
      <div className="dshr-importStatus" role="status" aria-live="polite">
        {importing !== null ? '正在写入供应商配置…' : ''}
      </div>
    </Modal>
  )
}
