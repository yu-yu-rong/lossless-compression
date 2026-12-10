# 图鸭

跨平台（**macOS / Windows 11**）图片压缩桌面应用，三栏布局：**项目列表 / 原图拖拽预览 / 压缩结果预览**。
默认**无损压缩**，可切换**有损压缩**并自由选择压缩率，换取更小的体积。

## 功能

- 项目管理：新建、双击重命名、删除，数据本地持久化
- 原图栏：拖拽或点击导入多张 PNG / JPEG / WebP / GIF / AVIF，缩略图预览、点击看大图
- 压缩设置（按项目记忆）：无损 / 有损模式切换；有损提供质量滑杆（10–100）与
  高质量 90 / 均衡 75 / 高压缩 55 / 极限 35 四档预设
- 一键「全部压缩」或单张压缩，实时状态（压缩中 / 已压缩 / 已最优 / 失败重试）；
  切换压缩设置后，已压缩的图片可单张「重压」或随「全部压缩」按新设置重压
- 结果栏：压缩前后体积对比、节省比例、无损 / 有损（含质量档位）标记，单张导出或批量导出到目录，可在访达 / 资源管理器中定位；GIF 缩略图展示静态首帧，点击大图和对比视图时播放动画
- 跟随系统深浅色外观；macOS 内嵌红绿灯，Windows 11 原生标题栏按钮

## 压缩模式

| 格式 | 无损（默认） | 有损（可选质量） |
| --- | --- | --- |
| PNG | 先分析内容再取体积最小的等价编码：颜色数 ≤ 256 可用精确调色板并降到最小位深，无透明的纯灰度图可降到 1bit；恒为不透明的冗余 alpha 通道直接丢弃。真彩色以及扫描线数据不超过 4 MiB 的 8 位索引色会比较无滤波和自适应滤波。约 100 万像素以内、索引编码还不够紧凑的 8 位索引彩图，也会尝试真彩色自适应滤波。16 位图保持 16 位 | 少色图保留精确调色板；复杂图保持真彩色，按质量和局部反差量化 RGB 预测残差。平滑区误差最多 2 级，细节区可压得更重；保留 alpha，不加抖动 |
| JPEG | jpegtran `-optimize`，渐进式与基线各优化一次取更小，DCT 域优化 Huffman 表，不再量化 | mozjpeg 重编码，同等画质下体积更小 |
| WebP | sharp 无损模式重编码（effort 6） | sharp 有损模式，质量可调 |
| GIF | 在移除注释和 XMP 的原始编码、两种调色板重编码中选最小的逐像素一致结果；动图按全部帧读写 | 按质量选择初始调色板并放宽帧间与调色板误差；逐档尝试到最多 256 色，取首个能缩小体积且保留透明度和动画信息的档位，无合适结果时尝试无损压缩 |
| AVIF | AVIF 无损模式（effort 4） | AVIF 有损模式（effort 2），质量 < 90 用 4:2:0 |

- **无损模式**：只校验比原图更小的候选。原图与候选**解码为原始像素逐字节比对**（16 位图按 16 位比对），不一致则丢弃候选；两侧都全透明的像素只比 alpha，因为 WebP 无损编码可能改写不可见的 RGB。动图（GIF / 动图 WebP）按全部帧比对，并额外校验帧数、帧高、帧延时与循环次数。
- **有损模式**：按所选质量重编码，颜色允许差异；GIF 额外校验全部帧的透明度和动画信息。质量越低通常压缩越狠。
- 两种模式下，若压缩后没有变小，都标记为「已最优」，不产出结果文件。

注意：重编码会剥离 EXIF / ICC 等元数据；GIF 无损保留原始编码时只移除注释和 XMP，其他扩展原样保留。有损模式会先把 EXIF 方向烘焙进像素，避免画面转向（动图不转）。

暂不支持：HEIC（iPhone 照片）、动图 PNG（APNG，libvips 读不出多帧，会被压成单帧，导入时直接拦截）、10 / 12 位 AVIF（预编译 sharp 只能写 8 位）。

GIF 无损的边界：源图调色板用满 256 色又带透明像素时，重编码可能无法通过逐像素校验。此时保留原始图像数据，仅移除可安全识别的注释和 XMP；若体积未变小则标记为「已最优」。

## 内置二进制

`vendor/jpegtran/` 内置各平台官方 jpegtran，无需用户安装任何依赖：

- `darwin/`：libjpeg-turbo 3.2.1 官方 universal 二进制（arm64 + x86_64），携带 `libjpeg.62.dylib`（已加 `@loader_path` rpath 并 ad-hoc 重签名）
- `win32/`：libjpeg-turbo x64 `jpegtran.exe` + `libjpeg-62.dll`（来自 imagemin/jpegtran-bin v7.0.0 官方 vendor）

sharp 为 N-API 预编译包，macOS / Windows 均开箱即用；Windows 的 `@img/sharp-win32-x64`
已列入依赖，配合 `scripts/after-pack.cjs` 保证在 mac 上交叉打包 Windows 时文件齐全。

## 开发与打包

```bash
npm install        # 安装依赖
npm run dev        # 开发模式（HMR）
npm run typecheck  # 类型检查
npm run build      # 构建产物到 out/
npm run build:mac  # 打包 macOS dmg（Apple Silicon）到 dist/
npm run build:win  # 打包 Windows x64 NSIS 安装包到 dist/（可在 mac 上交叉打包）
```

技术栈：Electron + electron-vite + React + TypeScript。
国内网络建议：`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ npm run build:win`

产物未做代码签名：macOS 首次打开需右键 → 打开（或 `xattr -cr`），Windows 会触发 SmartScreen 提示，选择「仍要运行」。

## 数据位置

项目与图片副本保存在应用数据目录（macOS：`~/Library/Application Support/LosslessCompress/store/`；
Windows：`%APPDATA%/LosslessCompress/store/`）。应用改名后数据目录沿用旧名 `LosslessCompress`，
升级不会丢失既有项目。导入的图片会复制一份进项目目录，导出前不会改动你的原始文件。
