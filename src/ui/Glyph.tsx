import { Canvas, Path2D, token, type Tokens } from 'nsh'

import { paths } from './iconPaths'

export type Tone = { [K in keyof Tokens]: Tokens[K] extends string ? K : never }[keyof Tokens]
export type Glyph = keyof typeof paths

/** 使用与浏览器客户端同源的 24 点轮廓。画布随主题重绘，路径对象只在首次使用时构建。 */
const contours = new Map<Glyph, Path2D[]>()
export function Icon(p: { name: Glyph; size?: number; tone?: Tone; testID?: string }) {
  const size = () => p.size ?? 14
  return (
    <Canvas
      testID={p.testID}
      style={{ width: size(), height: size(), flexShrink: 0 }}
      draw={(ctx) => {
        const name = p.name
        let line = contours.get(name)
        if (!line) {
          line = paths[name].map((segment) => new Path2D(segment))
          contours.set(name, line)
        }
        const ratio = size() / 24
        ctx.save()
        ctx.scale(ratio, ratio)
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        ctx.lineWidth = 1.8
        ctx.strokeStyle = token(p.tone ?? 'soft')
        for (const part of line) ctx.stroke(part)
        ctx.restore()
      }}
    />
  )
}
