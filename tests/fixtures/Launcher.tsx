import { LoreReader } from 'loreclient-native'
import { mount } from 'nsh'
import { Window } from 'nsh/desktop'

import icon from '../../assets/lore.png'
import { defaults } from '../../src/app/desk'
import { ReaderApp } from '../../src/app/ReaderApp'
import { DEFAULT_READER_PREFERENCES } from '../../src/features/native-reader/model'
import { createGateway } from '../../src/services/lore/nativeGateway'
import { nativeReader } from '../../src/services/lore/nativeReader'

// 测试只替换偏好的读写，避免自动恢复开发者的仓库。错误、目录探测和命令仍然调用实际的原生模块。
const MISSING_TEST_ROOT = '__lore_native_missing_directory_for_testing_478291__'
const reader = {
  ...nativeReader(LoreReader),
  preferences: async () => ({
    ...DEFAULT_READER_PREFERENCES,
    language: 'zh-CN' as const,
    theme: 'dark' as const,
    desktop: { ...defaults, recentRoots: [MISSING_TEST_ROOT] }
  }),
  save: async () => null
}
const gateway = createGateway(LoreReader)
mount(() => <Window id="main">{() => <ReaderApp api={reader} gateway={gateway} icon={icon} />}</Window>)
