/** 主机不依赖的历史会话控制器和只读选区规则。 */
export {
  canReadPatch,
  createReader,
  initialReaderState,
  makeReaderPatchKey,
  type ReaderController,
  type ReaderState
} from './model'
