import { Canvas, token } from 'nsh'

import type { RevisionGraphRowLayout } from '../../../src/shared/portable'

const lanes = ['lane-0', 'lane-1', 'lane-2', 'lane-3', 'lane-4', 'lane-5', 'lane-6', 'lane-7'] as const

/** 直接消费共享拓扑布局，与 Tauri `RevisionGraph` 对齐画布宽度、lane 间距与选中节点高亮。 */
export function Graph(props: {
  row: RevisionGraphRowLayout
  lanes: number
  height: number
  head?: boolean
  selected?: boolean
}) {
  return (
    <Canvas
      style={{ width: 58, height: props.height }}
      draw={(cx) => {
        const row = props.row
        const color = (n: number) => token(lanes[n % lanes.length])
        const step = Math.min(22, 34 / Math.max(1, props.lanes - 1))
        const x = (lane: number) => 17 + lane * step
        for (const line of row.lines) {
          const points: [number, number][] = []
          if (line.topLane !== undefined) points.push([x(line.topLane), 0])
          if (line.nodeLane !== undefined) points.push([x(line.nodeLane), props.height / 2])
          if (line.bottomLane !== undefined) points.push([x(line.bottomLane), props.height])
          if (points.length < 2) continue
          cx.beginPath()
          cx.moveTo(points[0][0], points[0][1])
          for (let i = 1; i < points.length; i++) {
            const [ax, ay] = points[i - 1]
            const [bx, by] = points[i]
            cx.bezierCurveTo(ax, (ay + by) / 2, bx, (ay + by) / 2, bx, by)
          }
          cx.strokeStyle = color(line.colorIndex)
          cx.lineWidth = line.topLane === 0 && line.bottomLane === 0 ? 1.7 : 1.6
          cx.stroke()
        }
        const emphasized = Boolean(props.selected || props.head)
        cx.beginPath()
        cx.arc(x(row.nodeLane), props.height / 2, emphasized ? 5.5 : 4.5, 0, Math.PI * 2)
        cx.fillStyle = token('background')
        cx.fill()
        cx.strokeStyle = color(row.nodeColorIndex)
        cx.lineWidth = emphasized ? 2.0 : 1.8
        cx.stroke()
        if (props.selected || props.head || row.isMerge) {
          cx.beginPath()
          cx.arc(x(row.nodeLane), props.height / 2, props.selected ? 2.4 : 2, 0, Math.PI * 2)
          cx.fillStyle = color(row.nodeColorIndex)
          cx.fill()
        }
      }}
    />
  )
}
