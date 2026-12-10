import { app } from 'electron'
import path from 'node:path'

/**
 * 内置的 jpegtran 二进制（vendor/jpegtran/）：
 * - darwin：libjpeg-turbo 官方 universal 版（arm64 + x86_64），dylib 随目录携带
 * - win32：libjpeg-turbo x64 版，libjpeg-62.dll 随目录携带
 * 开发模式位于项目根目录，打包后位于 resources/vendor。
 */
export function jpegtranBinary(): string {
  const base = app.isPackaged
    ? path.join(process.resourcesPath, 'vendor')
    : path.join(__dirname, '../../vendor')
  if (process.platform === 'win32') {
    return path.join(base, 'jpegtran', 'win32', 'jpegtran.exe')
  }
  if (process.platform === 'darwin') {
    return path.join(base, 'jpegtran', 'darwin', 'jpegtran')
  }
  throw new Error(`暂不支持的平台：${process.platform}`)
}
