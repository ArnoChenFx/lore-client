import { GitBranch } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { confirmLocalized } from '../../../i18n'
import { readErrorMessage } from '../../../shared/lib'
import { TextButton, TextInput } from '../../../shared/ui'
import type { BranchScope, ScopeRequest } from '../../../types'

interface ScopeManagerProps {
  disabled: boolean
  onScope: (request: ScopeRequest) => Promise<BranchScope | null>
  onChanged: () => Promise<void>
}

export function ScopeManager({ disabled, onScope, onChanged }: ScopeManagerProps) {
  const { t } = useTranslation()
  const [lookup, setLookup] = useState('')
  const [name, setName] = useState('')
  const [scope, setScope] = useState<BranchScope | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const busy = pending || disabled
  const nextName = name.trim()
  const readOnly = scope?.name.toLowerCase() === 'default'

  function clearSelection(query: string) {
    setLookup(query)
    setScope(null)
    setError('')
    setName('')
  }

  async function execute(request: ScopeRequest) {
    if (busy) return
    if (
      request.action === 'archive' &&
      !confirmLocalized(t('confirm.archiveScope', { name: scope?.name || request.id, id: request.id }))
    )
      return
    if (
      request.action === 'rename' &&
      !confirmLocalized(t('confirm.renameScope', { name: scope?.name || request.id, newName: request.name }))
    )
      return
    if (request.action === 'info') setScope(null)
    setPending(true)
    setError('')
    try {
      const result = await onScope(request)
      if (!result) return
      setScope(result)
      setLookup(result.archived ? result.id : result.name || result.id)
      setName('')
      if (request.action !== 'info') await onChanged()
    } catch (failure) {
      setError(readErrorMessage(failure))
    } finally {
      setPending(false)
    }
  }

  return (
    <section className="composition-manager" aria-busy={pending}>
      <header className="composition-manager__header">
        <span className="composition-manager__icon">
          <GitBranch size={17} />
        </span>
        <span>
          <strong>{t('manageScopes')}</strong>
          <small>{t('scopeManagerHint')}</small>
        </span>
      </header>
      <div className="composition-form">
        <label>
          <span>{t('scopeQuery')}</span>
          <TextInput disabled={busy} value={lookup} onChange={(event) => clearSelection(event.target.value)} />
        </label>
        <footer>
          {scope && (
            <small>
              <code>{scope.id}</code> {scope.archived ? t('scopeArchived') : scope.name}
            </small>
          )}
          <TextButton disabled={busy || !lookup} onClick={() => clearSelection('')}>
            {t('scopeClear')}
          </TextButton>
          <TextButton
            disabled={busy || !lookup.trim()}
            onClick={() => void execute({ action: 'info', scope: lookup.trim() })}
          >
            {t('loreOperation.readScope')}
          </TextButton>
        </footer>
        {!readOnly && (
          <>
            <label>
              <span>{t('scopeName')}</span>
              <TextInput disabled={busy} value={name} onChange={(event) => setName(event.target.value)} />
            </label>
            <footer>
              {scope && !scope.archived ? (
                <>
                  <TextButton disabled={busy} onClick={() => void execute({ action: 'archive', id: scope.id })}>
                    {t('loreOperation.archiveScope')}
                  </TextButton>
                  <TextButton
                    variant="primary"
                    disabled={busy || !nextName || nextName === scope.name}
                    onClick={() => void execute({ action: 'rename', id: scope.id, name: nextName })}
                  >
                    {t('loreOperation.renameScope')}
                  </TextButton>
                </>
              ) : (
                <TextButton
                  variant="primary"
                  disabled={busy || !nextName}
                  onClick={() => void execute({ action: 'create', name: nextName, id: scope?.id })}
                >
                  {scope ? t('scopeRestore') : t('loreOperation.createScope')}
                </TextButton>
              )}
            </footer>
          </>
        )}
        {error && (
          <small role="alert" className="dialog-inline-error">
            {error}
          </small>
        )}
      </div>
    </section>
  )
}
