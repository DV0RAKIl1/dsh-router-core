/**
 * 「从 DSH 模型添加供应商」弹窗。
 *
 * 数据来源是宿主自己的模型配置：先列出 settings 里声明过的自定义供应商，再由本插件
 * 翻译成供应商条目。本弹窗不读取、不展示任何 key。
 *
 * 交互是「先选定，再改地址」：地址只有一个输入框，永远可见、永远只属于当前选中的
 * 那一个供应商。地址框不在列表行里，所以搜索过滤掉行时不会把已经填好的地址冲掉。
 */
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
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [baseDraft, setBaseDraft] = useState('')

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const response = await fetch(`${ROUTER_API_BASE}/providers/importable`, { cache: 'no-store' })
        const data = await response.json() as { ok: boolean; providers?: ImportableProvider[]; error?: string }
        if (!response.ok || !data.ok || !Array.isArray(data.providers)) {
          throw new Error(data.error ?? '读取 DSH 模型供应商失败。')
        }
        if (!active) return
        setProviders(data.providers)
        const first = data.providers.find((candidate) => !candidate.alreadyAdded && !candidate.idConflict)
        if (first) {
          setSelected(first.provider)
          setBaseDraft(first.base)
        }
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

  const chosen = useMemo(() => {
    if (selected === null) return undefined
    return providers.find((provider) => provider.provider === selected)
      ?? providers.find((provider) => provider.supplierId === selected)
  }, [providers, selected])

  const select = (provider: ImportableProvider): void => {
    if (importing) return
    setSelected(provider.provider)
    setBaseDraft(provider.base)
  }

  const importSelected = async (): Promise<void> => {
    if (chosen === undefined || chosen.alreadyAdded || chosen.idConflict || importing) return
    setImporting(true)
    setError('')
    try {
      const response = await fetch(`${ROUTER_API_BASE}/providers/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: chosen.provider, base: baseDraft }),
        cache: 'no-store',
      })
      const data = await response.json() as { ok: boolean; error?: string; runtime?: { state?: string; note?: string } }
      if (!response.ok || !data.ok) throw new Error(data.error ?? '添加供应商失败。')
      const runtime = data.runtime
      // 只有「有别的实现但不认 responsesOnly」和「写入失败」两种状态需要用户动手，其余不必打扰。
      const runtimeNote = runtime?.state === 'existing-bundle' || runtime?.state === 'failed'
        ? ` ${runtime.note ?? ''}`
        : ''
      onImported(`已添加 ${chosen.name}。重启 DSH Web 后生效，随后在供应商详情中添加 API key。${runtimeNote}`)
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '添加供应商失败。')
    } finally {
      setImporting(false)
    }
  }

  return (
    <Modal title="从 DSH 模型添加供应商" onClose={onClose} className="dshr-importModal">
      <p className="dshr-muted dshr-importHint">
        选择在「模型」设置中配置的原生 Responses 自定义供应商。先点选一个，再改它的 API 地址；API key 不会复制，请在重启后添加。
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
          const busy = importing && selected === provider.provider
          const state = provider.alreadyAdded
            ? '已添加'
            : provider.idConflict
              ? 'ID 冲突'
              : busy
                ? '正在添加…'
                : selected === provider.provider
                  ? '已选定'
                  : '选定'
          return (
            <div className="dshr-importRow" key={provider.provider} role="listitem">
              <div className="dshr-importInfo">
                <div className="dshr-importName">{provider.name}</div>
                <span className="dshr-muted dshr-importModels">{provider.models.length} 个模型 · {provider.provider}</span>
              </div>
              <button
                type="button"
                className={provider.alreadyAdded
                  ? 'dshr-miniButton'
                  : selected === provider.provider
                    ? 'dshr-primaryButton dshr-importAction'
                    : 'dshr-miniButton dshr-importAction'}
                disabled={provider.alreadyAdded || provider.idConflict || importing}
                aria-pressed={selected === provider.provider}
                aria-label={`${state}：${provider.name}`}
                onClick={() => select(provider)}
              >
                {state}
              </button>
            </div>
          )
        })}
      </div>
      {chosen !== undefined && (
        <div className="dshr-importTarget">
          <label className="dshr-importSearchLabel" htmlFor="dshr-import-base">
            API 地址：<span className="dshr-mono">{chosen.name}</span>
          </label>
          <input
            id="dshr-import-base"
            className="dshr-input dshr-importEndpoint"
            type="url"
            value={baseDraft}
            onChange={(event) => setBaseDraft(event.currentTarget.value)}
            disabled={chosen.alreadyAdded || chosen.idConflict || importing}
            placeholder="https://api.example.com/v1"
            onClick={(event) => event.stopPropagation()}
          />
          <div className="dshr-importTargetFoot">
            {chosen.alreadyAdded
              ? <span className="dshr-muted">这个供应商已经在供应商配置里了。</span>
              : chosen.idConflict
                ? <span className="dshr-muted">生成出的 ID 与已加载的供应商冲突，请换一个供应商名。</span>
                : <span className="dshr-muted">写入的是 {chosen.supplierId}</span>}
            <button
              type="button"
              className="dshr-primaryButton dshr-importConfirm"
              disabled={chosen.alreadyAdded || chosen.idConflict || importing || baseDraft.trim() === ''}
              onClick={() => void importSelected()}
            >
              {importing ? '正在写入…' : '添加供应商'}
            </button>
          </div>
        </div>
      )}
      {error !== '' && <div className="dshr-importError" role="alert">{error}</div>}
      <div className="dshr-importStatus" role="status" aria-live="polite">
        {importing ? '正在写入供应商配置…' : ''}
      </div>
    </Modal>
  )
}
