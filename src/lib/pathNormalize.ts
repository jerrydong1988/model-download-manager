/**
 * 规范化 Windows / POSIX 路径分隔符，统一做大小写不敏感比较与前缀裁剪。
 * 零依赖叶子模块，供前端 lib 与组件共享。
 */

/** 去掉 Windows 逐字路径前缀 `\\?\`、统一为 `/`、折叠重复分隔符、去掉结尾分隔符。 */
export function normalizeSlashes(value: string): string {
  return value
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '')
}

/** 大小写不敏感的路径比较键。 */
export function pathKey(value: string): string {
  return normalizeSlashes(value).toLowerCase()
}

/** 绝对路径 → 相对目录的路径；不在该目录下时返回 null（保持目录边界安全）。 */
export function relativePathOf(filePath: string, baseDir: string): string | null {
  const base = normalizeSlashes(baseDir)
  if (!base) return null
  const normalized = normalizeSlashes(filePath)
  const lowerBase = base.toLowerCase()
  const lowerPath = normalized.toLowerCase()
  if (lowerPath === lowerBase) return ''
  if (!lowerPath.startsWith(`${lowerBase}/`)) return null
  return normalized.slice(base.length + 1)
}
