import { LoreReader } from 'loreclient-native'
import { mount } from 'nsh'
import { Window } from 'nsh/desktop'

import { createGateway } from '../src/services/lore/nativeGateway'
import { nativeReader } from '../src/services/lore/nativeReader'
import icon from './assets/lore.png'
import { ReaderApp } from './ReaderApp'

// 单独的原生窗口，既不加载 React 入口，也不创建用于承载旧界面的 WebView。
const reader = nativeReader(LoreReader)
const gateway = createGateway(LoreReader)
mount(() => (
  <Window id="main" title="Lore Native" defaultSize={{ width: 1440, height: 900 }} restoreBounds={true}>
    {() => <ReaderApp api={reader} gateway={gateway} icon={icon} />}
  </Window>
))
