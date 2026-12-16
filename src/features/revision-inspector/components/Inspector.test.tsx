import { describe, expect, it } from 'bun:test'

import { renderToStaticMarkup } from 'react-dom/server'

import i18n from '../../../i18n'
import { parseRepository } from '../../../services/lore/repositories'
import { projectRevisionHistory } from '../../../services/lore/revisions'
import { Inspector, InspectorTabs, RevisionDescription } from './Inspector'

describe('Revision Inspector history localization', () => {
  it('renders already-loaded revision facts after changing language without a history reload', async () => {
    await i18n.changeLanguage('en-US')
    const repository = parseRepository('/repository', [])
    const revision = projectRevisionHistory(
      [
        {
          revision: 'abcdef1234567890',
          revisionNumber: 12,
          parentIds: [],
          message: '',
          authorIdentity: '',
          committedAt: null
        }
      ],
      repository
    )[0]!
    const render = () =>
      renderToStaticMarkup(
        <Inspector
          revision={revision}
          activeTab="changes"
          onTabChange={() => undefined}
          changeListReady
          files={[]}
          diffs={[]}
          changeListLoading={false}
          changeListError={null}
          diffLoading={false}
          diffError={null}
          diffNotice={null}
          repositoryPath="/repository"
          onNotify={() => undefined}
          onRevealFile={() => undefined}
          onFileHistory={() => undefined}
          onResetFile={() => undefined}
        />
      )

    try {
      const english = render()
      expect(english).toContain('Unknown author')
      expect(english).toContain('Unknown time')
      expect(english).toContain('inspector-tabs')
      expect(english).toContain('File Tree')
      expect(english).not.toContain('Overview')
      expect(english).toContain('revision-changes-workspace')

      await i18n.changeLanguage('zh-CN')
      const chinese = render()
      expect(chinese).toContain('未知作者')
      expect(chinese).toContain('时间未知')
      expect(chinese).toContain(i18n.t('status.revisionLabel', { number: 12, id: 'abcdef12' }))
      expect(chinese).not.toContain('Unknown author')
    } finally {
      await i18n.changeLanguage('en-US')
    }
  })
})

describe('Revision Inspector Markdown description', () => {
  it('renders bullet lists, inline code, and external links while stripping raw HTML', () => {
    const repository = parseRepository('/repository', [])
    const revision = projectRevisionHistory(
      [
        {
          revision: 'abcdef1234567890',
          revisionNumber: 135,
          parentIds: ['1111111111111111'],
          message: [
            'Decoupled zone entity ownership.',
            '* Query `FZoneSharedFragment` instead of spawner list.',
            '* See [docs](https://example.com) and ![diagram](https://example.com/img.png).',
            '<script>alert(1)</script>'
          ].join('\n'),
          authorIdentity: 'alice',
          committedAt: Date.parse('2026-12-09T17:44:00.000Z')
        }
      ],
      repository
    )[0]!

    const html = renderToStaticMarkup(<RevisionDescription revision={revision} />)

    expect(html).toContain('<p>Decoupled zone entity ownership.</p>')
    expect(html).toContain('<ul>')
    expect(html).toContain('<li>Query <code>FZoneSharedFragment</code> instead of spawner list.</li>')
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">docs</a>')
    expect(html).toContain('<span class="inspector__description-image-alt">diagram</span>')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<script>')
  })
})

describe('Revision Inspector change counts', () => {
  it('does not render an unknown lightweight change count as zero', () => {
    const html = renderToStaticMarkup(
      <InspectorTabs activeTab="changes" filesChanged={undefined} onTabChange={() => undefined} />
    )

    // 文案取决于当前测试进程的全局语言；这里只验证未知数量不会被伪装为真实的零。
    expect(html).not.toContain('<small>0</small>')
  })

  it('renders the exact lightweight change count after loading', () => {
    const zeroHtml = renderToStaticMarkup(
      <InspectorTabs activeTab="changes" filesChanged={0} onTabChange={() => undefined} />
    )
    const nonZeroHtml = renderToStaticMarkup(
      <InspectorTabs activeTab="changes" filesChanged={3} onTabChange={() => undefined} />
    )

    expect(zeroHtml).toContain('<small>0</small>')
    expect(nonZeroHtml).toContain('<small>3</small>')
  })
})
