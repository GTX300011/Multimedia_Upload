# Multimedia Auto Upload

一个纯 JavaScript 编写的 Obsidian 插件：在编辑器里**粘贴 / 拖拽**图片、音频、视频时，自动上传到本机运行的 [PicList](https://piclist.cn/)，并把云端链接插入到正文。

- 图片 → `![](https://.../a.png)`
- 音频 → `<audio controls src="https://.../a.mp3"></audio>`
- 视频 → `<video controls width="100%" src="https://.../a.mp4"></video>`

> 仅支持桌面端（`isDesktopOnly: true`），因为需要访问 `127.0.0.1` 上的本地服务。

---

## 功能特性

- **粘贴 / 拖拽拦截**：使用 Obsidian 官方事件 `editor-paste` / `editor-drop`，并 `preventDefault()` 阻止文件被存进附件目录、阻止生成 `![[文件名]]` 本地内链。
- **占位符机制**：上传期间先插入 `![上传中...xxxx]()`，上传完成后按占位符精确替换。上传过程中移动光标、继续打字、切换文件都不会插错位置，多文件顺序也不会乱。
- **大文件友好**：使用 Obsidian 的 `requestUrl`（Electron `net` 模块，无 CORS 限制），手工拼 `multipart/form-data` 以 `ArrayBuffer` 发送二进制，不经过原生 `fetch`。
- **双通道上传**：优先 multipart 发送文件字节；失败时若文件有本地路径（拖拽进编辑器的情况），再让 PicList 直接读路径（`{ "list": ["C:\\...\\a.mp4"] }`）。
- **失败兜底**：PicList 未启动或上传失败时，右上角 `Notice` 提示，并按 Obsidian 的「新附件默认位置」设置把文件保存到本地，插入 `![[路径]]`，行为与原生一致。
- **Ctrl / Cmd + 拖拽**：不上传，保持 Obsidian 原本的本地保存行为。
- **混合类型保护**：只有全部文件都是图片/音视频时才接管，图片 + PDF 这种混合拖拽会原样交给 Obsidian。

## 支持的格式

| 类型 | 扩展名 |
| --- | --- |
| 图片 | `png` `jpg` `jpeg` `gif` `webp` `bmp` `svg` `avif` |
| 音频 | `mp3` `wav` `m4a` `aac` `flac` `ogg` `opus` |
| 视频 | `mp4` `webm` `mov` `mkv` `m4v` `avi` |

只按扩展名 / MIME 判断，想加格式改 `main.js` 顶部的 `IMAGE_EXTS` / `AUDIO_EXTS` / `VIDEO_EXTS` 即可。

## 依赖

1. 安装并运行 [PicList](https://piclist.cn/)。
2. 在 PicList 中配置好图床。
3. 确认 PicList 的内置服务已开启，地址为 `http://127.0.0.1:36677/upload`。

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

无设置面板，接口地址硬编码在 `main.js` 顶部：

```js
const PICLIST_UPLOAD_URL = 'http://127.0.0.1:36677/upload';
const MULTIPART_FIELD = 'list'; // PicList 用 multer().any()，字段名任意
```

## 已知限制

- 无法在移动端使用（需要访问本地 HTTP 服务）。
- 上传是串行的，一次拖入很多大视频会按顺序逐个上传。
- 剪贴板里的图片没有本地路径，只能走 multipart；若 PicList 所在机器与 Obsidian 不在同一台机器上，则无法使用。

## 开发与发布

没有构建步骤，`main.js` 直接就是可运行的 CommonJS 文件。

发布新版本：

```bash
# 1. 修改 manifest.json 里的 version
# 2. 提交并打 tag
git commit -am "release: v1.0.0"
git tag v1.0.0
git push && git push --tags
```

推送 tag 后，`.github/workflows/release.yml` 会自动创建 Release 并附上 `main.js`、`manifest.json`。

## 致谢

事件拦截、占位符替换、`webUtils.getPathForFile` 等实现思路参考了 [obsidian-image-auto-upload-plugin](https://github.com/renmu123/obsidian-image-auto-upload-plugin)（MIT）。

## License

MIT
