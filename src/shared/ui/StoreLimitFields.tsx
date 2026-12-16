import { useTranslation } from 'react-i18next'

import type { StoreLimits } from '../../types'
import { NumberInput } from './ControlPrimitives'

export const defaultStoreLimits: StoreLimits = { maxSizeMib: 0, maxCapacity: 0 }

export function validStoreLimits({ maxSizeMib, maxCapacity }: StoreLimits) {
  return (
    Number.isInteger(maxSizeMib) &&
    maxSizeMib >= 0 &&
    maxSizeMib <= 0xffffffff &&
    Number.isSafeInteger(maxCapacity) &&
    (maxCapacity === 0 || maxCapacity >= 1048576)
  )
}

/** 两种 Store 均以 0 表示让 Lore 使用默认值。 */
export function StoreLimitFields({
  limits,
  onChange,
  disabled
}: {
  limits: StoreLimits
  onChange: (limits: StoreLimits) => void
  disabled: boolean
}) {
  const { t } = useTranslation()
  return (
    <div className="store-limit-fields">
      <label className="field-stack">
        <span>{t('storeSizeMib')}</span>
        <NumberInput
          disabled={disabled}
          min={0}
          max={0xffffffff}
          placeholder="10240"
          value={limits.maxSizeMib || ''}
          onChange={(event) => onChange({ ...limits, maxSizeMib: Number(event.target.value) })}
        />
      </label>
      <label className="field-stack">
        <span>{t('storeCapacity')}</span>
        <NumberInput
          disabled={disabled}
          min={1048576}
          max={Number.MAX_SAFE_INTEGER}
          placeholder="2000000"
          value={limits.maxCapacity || ''}
          onChange={(event) => onChange({ ...limits, maxCapacity: Number(event.target.value) })}
        />
      </label>
      <small role={validStoreLimits(limits) ? undefined : 'alert'}>
        {validStoreLimits(limits) ? t('storeLimitHint') : t('storeLimitInvalid')}
      </small>
    </div>
  )
}
