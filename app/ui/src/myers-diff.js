// 两端共用同一差异算法，保留桌面现有导出路径。
export {
  ASYNC_DIFF_LINE_THRESHOLD,
  ASYNC_DIFF_CHAR_THRESHOLD,
  isLargeDiff,
  computeLineDiff,
  computeLineDiffAsync,
  buildDiffHunks,
} from '../../../ds-bot/src/shared/extras/myers-diff.js'
