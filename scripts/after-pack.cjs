const fs = require('fs')
const path = require('path')

/**
 * 在 mac 上交叉打包 Windows 时，electron-builder 不会带上 win32 平台的
 * sharp 预编译包，这里手动补进 asar.unpacked，保证 Windows 上可运行。
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return
  const destRoot = path.join(
    context.appOutDir,
    'resources',
    'app.asar.unpacked',
    'node_modules',
    '@img'
  )
  for (const pkg of ['sharp-win32-x64']) {
    const src = path.join(context.packager.projectDir, 'node_modules', '@img', pkg)
    if (!fs.existsSync(src)) {
      throw new Error(`缺少 @img/${pkg}，请先执行 npm install`)
    }
    fs.cpSync(src, path.join(destRoot, pkg), { recursive: true })
  }
}
