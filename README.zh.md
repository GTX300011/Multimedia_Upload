# Multimedia Auto Upload

[English](README.md) | 简体中文

一个纯 JavaScript 编写的 Obsidian 插件：在编辑器里**粘贴 / 拖拽**图片、音频、视频时，自动上传到本机运行的 [PicList](https://piclist.cn/)，并把云端链接插入到正文。

- 图片 → `![](https://.../a.png)`
- 音频 → `<audio controls src="https://.../a.mp3"></audio>`
- 视频 → `<video controls width="100%" src="https://.../a.mp4"></video>`

> **Not a replacement for Image Auto Upload.** This plugin adds audio and video support to the PicList workflow. With both plugins enabled, images stay with [Image Auto Upload](https://github.com/renmu123/obsidian-image-auto-upload-plugin) and only audio/video files are uploaded here — no duplicate uploads.
>
> 本插件是 Image Auto Upload 的**补充**而非替代：两个都开启时，图片交给它，本插件只负责音频和视频。

> **桌面端与移动端均可使用**（`isDesktopOnly: false`）。PicList 模式需要访问 `127.0.0.1`，仅桌面端可用；内置 S3 / 阿里云 OSS 上传和查看在手机端也能用。

## 与 Image Auto Upload 共存

本插件定位是 [Image Auto Upload](https://github.com/renmu123/obsidian-image-auto-upload-plugin) 的**补充**，不是替代品：它管图片，本插件补上音频和视频。

两个插件可以同时启用，不会重复上传：

- 默认 `imageMode = 'auto'`（设置面板里可改）：每次事件时检测官方插件是否已启用。已启用 → 本插件**只接管音频和视频**，图片完全不碰（不 `preventDefault`，事件继续交给官方插件处理）；未启用 → 本插件自己处理图片，独立可用。
- 想强制自己处理图片：设置面板里把「图片处理策略」改成 `always`（此时**不要**再开官方插件，否则一张图会被传两次）。
- 只想做音视频、永远不碰图片：改成 `never`。
- 两个插件 id 不同（`obsidian-image-auto-upload-plugin` / `multimedia-auto-upload`），Obsidian 会同时加载，互不覆盖。

> 注意：如果一次拖入「图片 + 视频」这种混合批次，本插件会整批放行（交给官方插件 / Obsidian），避免批次被拆成两半、链接顺序错乱。

## 功能特性

- **粘贴 / 拖拽拦截**：使用 Obsidian 官方事件 `editor-paste` / `editor-drop`，并 `preventDefault()` 阻止文件被存进附件目录、阻止生成 `![[文件名]]` 本地内链。
- **占位符机制**：上传期间先插入 `![上传中...xxxx]()`，上传完成后按占位符精确替换。上传过程中移动光标、继续打字、切换文件都不会插错位置，多文件顺序也不会乱。
- **大文件友好**：使用 Obsidian 的 `requestUrl`（Electron `net` 模块，无 CORS 限制），手工拼 `multipart/form-data` 以 `ArrayBuffer` 发送二进制，不经过原生 `fetch`。
- **双通道上传**：优先 multipart 发送文件字节；失败时若文件有本地路径（拖拽进编辑器的情况），再让 PicList 直接读路径（`{ "list": ["C:\\...\\a.mp4"] }`）。
- **内置 S3 上传**：不装 PicList 也能用，支持 AWS S3 / Cloudflare R2 / MinIO / B2，插件自己用 AWS Signature V4 签名；公开桶出永久链接，私有桶出预签名链接。
- **内置阿里云 OSS**：原生 V1 签名，链接不绑域名，自定义域名可直接用，有效期可设几年。
- **上传进度条**：用 XHR 发文件，Notice 和状态栏里显示百分比，可随时点「取消」中断当前上传；没配 CORS 时自动回退到 `requestUrl`。
- **本地附件一键上云**：命令面板「上传当前笔记的本地附件到云端」「上传整个仓库的本地附件到云端」，把已有的 `![[xxx.png]]` / `![](...)` 本地媒体附件批量上传到 OSS 并替换成云端链接（原文件保留在本地）。
- **对象名唯一**：上传后是 `20261214-164649-image-a1b2.png`，同名截图不会互相覆盖。
- **右键图片菜单**：右键 OSS 里的图片可以旋转（90° / 180° / 270° 或 ±5° 微调）、拖拽框选裁剪（支持鼠标和触屏）并覆盖云端对象；也可以复制云端链接、复制图片、重置大小、移除图片（可选同时删除云端对象）。
- **右键音频/视频菜单**：复制云端链接、另存为…（下载到本地）、保存到笔记库（存到 `media/` 并插入 `![[...]]`）、移除（可选同时删除云端对象）。
- **覆盖前备份原图**：旋转 / 裁剪 / 批量旋转覆盖云端图片前，把当前原图另存到桶里的 `_originals/<key>`（设置可关；死链清理会跳过这个目录）。
- **上传前图片处理（OSS）**：可选压缩质量、最大宽度、转 WebP、去 EXIF（含 GPS）；对粘贴/拖入和本地附件上传都生效。
- **批量旋转 / 死链清理**：命令面板提供「批量旋转当前笔记的图片」和「清理云端未被引用的对象（死链）」，死链清理可逐条勾选后再删除。
- **全仓库签名续期**：命令「刷新整个仓库即将过期的链接」，把已过期或 24 小时内过期的签名链接批量重签（只改链接，不动内容）。
- **失败兜底**：PicList 未启动或上传失败时，右上角 `Notice` 提示，并按 Obsidian 的「新附件默认位置」设置把文件保存到本地，插入 `![[路径]]`，行为与原生一致。
- **Ctrl / Cmd + 拖拽**：不上传，保持 Obsidian 原本的本地保存行为。
- **混合类型保护**：只有全部文件都是图片/音视频时才接管，图片 + PDF 这种混合拖拽会原样交给 Obsidian。
- **可与官方插件共存**：检测到 Image Auto Upload 已启用时自动让位，只处理音频/视频（见上一节）。
- **设置面板**：接口地址、图片策略可改，带「测试连接」按钮；配置存在 `data.json`，插件更新不丢。

## 支持的格式

| 类型 | 扩展名 |
| --- | --- |
| 图片 | `png` `jpg` `jpeg` `gif` `webp` `bmp` `svg` `avif` |
| 音频 | `mp3` `wav` `m4a` `aac` `flac` `ogg` `opus` |
| 视频 | `mp4` `webm` `mov` `mkv` `m4v` `avi` |

只按扩展名 / MIME 判断，想加格式改 `main.js` 顶部的 `IMAGE_EXTS` / `AUDIO_EXTS` / `VIDEO_EXTS` 即可。

## 依赖

上传方式在设置里二选一。

**PicList（默认）**

1. 安装并运行 [PicList](https://piclist.cn/)。
2. 在 PicList 中配置好图床。
3. 确认 PicList 的内置服务已开启，地址为 `http://127.0.0.1:36677/upload`。

**S3 兼容存储（插件内置，不需要外部软件）**

- 支持 AWS S3、Cloudflare R2、MinIO、Backblaze B2。
- 需要一个对该桶有对象写权限的密钥。
- 公开读：在桶上开启公共读，或前面挂 CDN 后填「公开访问前缀」。
- 私有：插件插入的是 **预签名链接**（AWS SigV4，最长 7 天）。过期后运行命令「重新签发私有链接（当前笔记）」续期。

**阿里云 OSS（插件内置，原生签名）**

- 用 OSS V1 签名，链接不绑定域名：默认域名和自定义域名通用。
- 「访问地址」填自定义域名（如 `https://cdn.example.com`），再填桶名和 RAM 密钥。密钥需要 `PutObject` / `GetObject`；如果要用"删除云端对象 / 清理死链"，还要加 `ListObjects` 和 `DeleteObject`。
- 私有链接默认签名 **24 小时**。靠两个机制保证能看：**渲染时重新签名**（打开笔记时现签，图片/视频一直能显示）+ **每 30 分钟检查打开的笔记**，把快过期的链接重签并用文件层改写写回（跳过正在编辑的笔记，不会移动光标）。另外提供命令「刷新整个仓库即将过期的链接」和「重新签发私有链接（当前笔记）」手动续期。以上都是本地 HMAC 计算，不发请求、不消耗流量。
- 上传有实时进度条（走 XHR）；如果没配 CORS，会自动回退到无进度的 `requestUrl`。

## 安装

### 方式一：手动安装

1. 下载本仓库的 `main.js` 和 `manifest.json`。
2. 在你的 vault 中创建目录 `.obsidian/plugins/multimedia-auto-upload/`，把两个文件放进去。
3. 重启 Obsidian → 设置 → 第三方插件 → 关闭安全模式 → 启用 **Multimedia Auto Upload**。

### 方式二：BRAT

1. 安装 [BRAT](https://github.com/TfTHacker/obsidian42-brat) 插件。
2. BRAT → `Add Beta plugin` → 填入 `GTX300011/Multimedia_Upload`。
3. 启用插件。

> BRAT 需要仓库有 release（本仓库第一次发布会附上 `main.js` 与 `manifest.json`）。

### 方式三：git clone

```bash
cd "<你的 vault>/.obsidian/plugins"
git clone https://github.com/GTX300011/Multimedia_Upload.git multimedia-auto-upload
```

## 配置

插件带一个简单的设置面板：**设置 → 第三方插件 → Multimedia Auto Upload**（左侧会出现入口）。

| 选项 | 说明 |
| --- | --- |
| 上传方式 | `PicList 本地服务` / `S3 兼容存储（内置上传）` / `阿里云 OSS（原生签名）` |
| PicList 上传地址 | 默认 `http://127.0.0.1:36677/upload`，改完立即生效 |
| 访问方式（S3） | `公开读` 插入永久链接；`私有` 插入带密钥签名的预签名链接 |
| 链接有效期（S3） | 1~7 天，SigV4 上限是 7 天 |
| 公开访问前缀（S3） | 例如 `https://cdn.example.com` 或 `https://pub-xxxx.r2.dev` |
| Endpoint / Region / Bucket（S3） | 标准 S3 配置，R2 的 Region 填 `auto` |
| 访问方式（OSS） | `私有（URL 签名）` 或 `公开读` |
| 签名有效期（OSS） | 小时，默认 24 |
| 渲染时重新签名（OSS） | 显示时现签，笔记里存的签名过期也能看 |
| 自动续期打开的笔记（OSS） | 每 30 分钟检查一次，已过期或 1 小时内过期的自动重签并写回（跳过正在编辑的笔记） |
| 覆盖前备份原图（OSS） | 旋转/裁剪/批量旋转覆盖前把原图另存到 `_originals/<key>`，默认开启 |
| 上传前压缩图片 / 质量 / 最大宽度（OSS） | 压缩 JPG/WebP，按需缩小尺寸；GIF、SVG 不处理 |
| 上传前转 WebP / 去 EXIF（OSS） | 转 WebP（扩展名一起改）或重新编码去除 EXIF/GPS |
| 访问地址（OSS） | 自定义域名，如 `https://cdn.example.com` |
| Bucket（OSS） | 即使走自定义域名也要填，签名里包含 `/桶名/key` |
| 旧图床前缀（OSS） | 可选，用于「替换旧图床链接（当前笔记）」和「替换整个仓库的旧图床链接」两个命令 |
| Access Key ID / Secret Access Key | 明文保存在 `data.json`，请使用权限最小的密钥 |
| 对象名前缀 | 相当于目录，默认 `obsidian` |
| Path-style 访问（S3） | MinIO / R2 / B2 开启；AWS S3 可关闭 |
| 图片处理策略 | `auto` 与官方插件共存 / `always` 图片也归本插件 / `never` 只做音视频 |
| 测试 | 真实上传一个几十字节的测试对象，验证地址/桶名/密钥/权限 |
| 恢复默认 | 一键重置 |

> **关于私有桶**：浏览器和 Electron 的 webview 加载 `<img src>` 时不会带认证头，所以私有桶只能通过预签名链接访问，而预签名链接**最长 7 天**。想要长期有效，要么开启公共读，要么在桶前面挂一个带令牌的 CDN / 网关，把地址填进「公开访问前缀」。

配置保存在 `.obsidian/plugins/<插件目录>/data.json`，更新插件不会被覆盖。只有需要加新格式（`IMAGE_EXTS` / `AUDIO_EXTS` / `VIDEO_EXTS`）时才需要改 `main.js`。

## 已知限制

- 手机端可用 S3 / OSS 上传和查看；PicList 模式仅桌面端（需要 `127.0.0.1`），拖拽上传也仅桌面端。
- 上传是串行的，一次拖入很多大视频会按顺序逐个上传。
- 大文件目前是整文件一次 PUT（OSS 单次上限 5 GB），超大视频会占用较多内存；「取消」会中断当前 XHR 上传，若已回退到 `requestUrl` 则要等当前请求结束才停止。
- 「上传本地附件到云端」「上传前图片处理」「覆盖前备份原图」仅阿里云 OSS 模式可用。
- 剪贴板里的图片没有本地路径，只能走 multipart；若 PicList 所在机器与 Obsidian 不在同一台机器上，则无法使用。

## FAQ

**为什么这个仓库只有几个文件，而 Image Auto Upload 有一堆文件？**

因为那个仓库是 TypeScript 开发工程：`src/` 是源码，`rollup.config.js` / `tsconfig.json` / `package.json` / `pnpm-lock.yaml` 是构建工具链，`test/` 是测试，`lang/locale/*` 是 20 多种翻译，`CHANGELOG.md` 是发布记录。**Obsidian 运行时真正只加载 3 个文件：`manifest.json`、`main.js`、`styles.css`**，其余在发布 Release 时都被编译进 `main.js`。

本仓库是手写纯 JavaScript、零构建，`main.js` 即全部逻辑，所以文件少。文件数量和功能多少没有关系。

**会和 Image Auto Upload 冲突吗？**

不会。两个插件 id 不同，Obsidian 会同时加载；本插件检测到官方插件已启用时会跳过图片，只处理音频和视频（详见「与 Image Auto Upload 共存」）。

**能上传到官方插件支持的 PicGo / PicGo-Core 吗？**

本插件只对接 PicList 的本地 HTTP 接口（`127.0.0.1:36677`）。PicList 本身兼容 PicGo 配置，所以图床设置可以直接复用。

## 隐私与网络访问

- 插件不收集任何数据，没有统计、没有遥测、没有广告。
- 只有在你主动粘贴 / 拖入文件，或运行「上传本地附件」/「刷新链接」/「替换旧链接」/「测试连接」等命令时才会读取本地笔记或访问网络，不会在后台扫描或上传仓库里的文件。
- 网络请求只发往你在设置里配置的服务：本机 PicList 地址（`127.0.0.1:36677`）、自建 S3/R2 端点，或阿里云 OSS 的访问域名。

## 开发与发布

没有构建步骤，`main.js` 直接就是可运行的 CommonJS 文件。

发布新版本（**tag 必须和 `manifest.json` 的 `version` 完全一致，不能加 `v` 前缀**，否则 Obsidian 找不到对应 Release）：

```bash
# 1. 同步修改 manifest.json 与 versions.json 里的 version
# 2. 提交并打 tag
git commit -am "release: 1.3.0"
git tag 1.3.0
git push && git push --tags
```

推送 tag 后，`.github/workflows/release.yml` 会自动创建 Release 并附上 `main.js`、`manifest.json`。

## 致谢

事件拦截、占位符替换、`webUtils.getPathForFile` 等实现思路参考了 [obsidian-image-auto-upload-plugin](https://github.com/renmu123/obsidian-image-auto-upload-plugin)（MIT）。

## License

MIT
