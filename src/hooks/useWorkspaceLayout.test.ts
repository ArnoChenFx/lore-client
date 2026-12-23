import { describe, expect, it } from 'bun:test'

import {
  DEFAULT_WORKSPACE_LAYOUT,
  resolveWorkspaceColumns,
  workspaceLayoutReducer,
  type WorkspaceLayoutState
} from './useWorkspaceLayout'

function initialState(): WorkspaceLayoutState {
  const layout = { ...DEFAULT_WORKSPACE_LAYOUT }
  return { layout, committedLayout: layout }
}

describe('workspace layout commit boundaries', () => {
  it('reserves space for the pinned tree and restores a wider primary pane when unpinned', () => {
    const layout = { ...DEFAULT_WORKSPACE_LAYOUT, primaryWidth: 920 }
    expect(resolveWorkspaceColumns(layout, 1278, 736, true)).toEqual({ sidebarWidth: 224, primaryWidth: 704 })
    expect(resolveWorkspaceColumns(layout, 1278, 736, false)).toEqual({ sidebarWidth: 0, primaryWidth: 920 })
    expect(resolveWorkspaceColumns(DEFAULT_WORKSPACE_LAYOUT, 1278, 440, true).primaryWidth).toBe(507)
    expect(resolveWorkspaceColumns(DEFAULT_WORKSPACE_LAYOUT, 1918, 440, true).primaryWidth).toBe(736)
  })

  it('updates the drag preview without broadcasting preferences until the final commit', () => {
    let state = initialState()
    const saved = state.committedLayout
    for (let width = 250; width <= 350; width += 1) {
      state = workspaceLayoutReducer(state, { type: 'sidebar', width, containerWidth: 1600, commit: false })
      expect(state.committedLayout).toBe(saved)
    }
    expect(state.layout.sidebarWidth).toBe(350)

    const preview = state.layout
    state = workspaceLayoutReducer(state, { type: 'sidebar', width: 350, containerWidth: 1600, commit: true })
    expect(state.layout).toBe(preview)
    expect(state.committedLayout).toBe(preview)
    expect(workspaceLayoutReducer(state, { type: 'sidebar', width: 350, containerWidth: 1600, commit: true })).toBe(
      state
    )
  })

  it('commits the clamped inspector size and retains the center minimum during drag', () => {
    const state = workspaceLayoutReducer(initialState(), {
      type: 'inspector',
      width: 2000,
      containerWidth: 1200,
      commit: false
    })
    expect(state.layout.inspectorWidth).toBe(875)
    expect(state.committedLayout.inspectorWidth).toBe(620)
    const final = workspaceLayoutReducer(state, { type: 'inspector', width: 2000, containerWidth: 1200, commit: true })
    expect(final.committedLayout.inspectorWidth).toBe(875)
  })

  it('commits keyboard changes, resets, hydration and window fitting without a pointer session', () => {
    let state = workspaceLayoutReducer(initialState(), {
      type: 'sidebar',
      width: 280,
      containerWidth: 1600,
      commit: true
    })
    expect(state.committedLayout.sidebarWidth).toBe(280)
    state = workspaceLayoutReducer(state, { type: 'reset', containerWidth: 1600 })
    expect(state.committedLayout).toEqual(DEFAULT_WORKSPACE_LAYOUT)
    state = workspaceLayoutReducer(state, {
      type: 'hydrate',
      layout: { sidebarWidth: 300, inspectorWidth: 800 },
      containerWidth: 1600
    })
    expect(state.committedLayout).toEqual({ sidebarWidth: 300, inspectorWidth: 800 })
    state = workspaceLayoutReducer(state, { type: 'fit', containerWidth: 1000 })
    expect(state.committedLayout).toEqual({ sidebarWidth: 300, inspectorWidth: 675 })
  })

  it('commits clamped primary column widths, preserves right inspector minimum, and clears override on reset', () => {
    let state = workspaceLayoutReducer(initialState(), {
      type: 'primary',
      width: 1100,
      containerWidth: 1200,
      commit: false
    })
    expect(state.layout.primaryWidth).toBe(855)
    expect(state.committedLayout.primaryWidth).toBeUndefined()

    state = workspaceLayoutReducer(state, {
      type: 'primary',
      width: 1100,
      containerWidth: 1200,
      commit: true
    })
    expect(state.committedLayout.primaryWidth).toBe(855)

    state = workspaceLayoutReducer(state, { type: 'fit', containerWidth: 1000 })
    expect(state.committedLayout.primaryWidth).toBe(655)

    state = workspaceLayoutReducer(state, { type: 'reset', containerWidth: 1600 })
    expect(state.committedLayout).toEqual(DEFAULT_WORKSPACE_LAYOUT)
    expect(state.committedLayout.primaryWidth).toBeUndefined()
  })
})
