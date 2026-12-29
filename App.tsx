import { LoreReader } from 'loreclient-native'
import { mount } from 'nsh'
import { Window } from 'nsh/desktop'

import icon from './assets/lore.png'
import { ReaderApp } from './src/app/ReaderApp'
import { createGateway } from './src/services/lore/nativeGateway'
import { nativeReader } from './src/services/lore/nativeReader'

// 原生主窗口入口：通过 NSH 宿主和嵌入式 Rust Lore 扩展直接驱动客户端。
const reader = nativeReader(LoreReader)
const gateway = createGateway(LoreReader)
mount(() => (
  <Window
    id="main"
    title="Lore Client"
    titleBar={{ style: 'hidden', height: 30, controls: 'app' }}
    minSize={{ width: 1100, height: 640 }}
    defaultSize={{ width: 1440, height: 900 }}
    restoreBounds={true}
  >
    {() => <ReaderApp api={reader} gateway={gateway} icon={icon} />}
  </Window>
))
