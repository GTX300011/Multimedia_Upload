/*
 * Multimedia Auto Upload —— Obsidian 插件（纯 JavaScript，无需编译）
 * =============================================================================
 * 功能：在编辑器里「粘贴」或「拖拽」图片 / 音频 / 视频时，自动上传到本地 PicList，
 *       然后把云端地址以 Markdown（图片）或 HTML（音频 / 视频）的形式插入正文。
 *
 * 与官方 Image Auto Upload 的关系（重要）：
 *   本插件定位为「补充」，不是替代。只要检测到官方插件已启用（见 IMAGE_MODE = 'auto'），
 *   本插件就只接管音频 / 视频，把图片完全让给官方插件处理，两个插件可以同时开启。
 *   两者都监听 editor-paste / editor-drop，但本插件在该场景下不会 preventDefault，
 *   事件会继续传给官方插件的监听器，所以不会重复上传。
 *
 * 设计参考：obsidian-image-auto-upload-plugin (renmu123, MIT)
 *   - 使用官方 workspace 事件 editor-paste / editor-drop，而不是直接监听 DOM，
 *     这样能直接拿到正确的 Editor 实例，也不会和其它插件抢事件；
 *   - 采用「占位符」方案：先同步插入 `![上传中...id]()`，
 *     上传完成后再按占位符查找替换。好处是上传期间用户移动光标、继续打字、
 *     甚至切换文件都不会插错位置，多文件顺序也天然正确；
 *   - 拖拽时用 electron 的 webUtils.getPathForFile 取本地真实路径
 *     （Electron 32 之后 File.path 已被移除）；
 *   - Ctrl / Cmd + 拖拽 = 跳过上传，保持 Obsidian 原本的本地保存行为。
 *
 * 与 PicList 的通信要点（已对照 PicList 源码 src/main/server/requestBody.ts 确认）：
 *   - PicList 服务端用 multer().any() 解析 multipart，字段名随意，这里用 "list"；
 *   - requestUrl 的 body 只接受 string / ArrayBuffer，不接受 FormData 对象，
 *     所以 multipart 报文体必须自己按字节拼出来（下面的 uploadOneFile）。
 *   - 必须用 requestUrl（走 Electron net 模块）才能绕开 CORS，不能用 fetch。
 */

'use strict';

const { Plugin, PluginSettingTab, Setting, Notice, requestUrl } = require('obsidian');

/* =============================================================================
 * 一、配置区
 *   默认值写在这里；实际运行时读的是 data.json（设置面板里可改）。
 * ========================================================================== */

const DEFAULT_SETTINGS = {
  // PicList 本地服务地址（默认端口 36677）
  uploadUrl: 'http://127.0.0.1:36677/upload',
  // 图片处理策略，见下方注释
  imageMode: 'auto',
};

// multipart 里的字段名。PicList 用 multer().any()，字段名随意，
// 这里沿用 Image Auto Upload 的 "list"，兼容性最好。
const MULTIPART_FIELD = 'list';

// 支持的扩展名（想加格式直接往数组里加）
const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif'];
const AUDIO_EXTS = ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus'];
const VIDEO_EXTS = ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'avi'];

// 上传期间插进正文的占位符前缀（替换时会整段查找）
const PLACEHOLDER_PREFIX = '![上传中...';

/* -----------------------------------------------------------------------------
 * 图片处理策略（设置面板里的「图片处理策略」下拉框，存到 data.json）
 * -----------------------------------------------------------------------------
 *   'auto'   （默认）检测到官方插件已启用时，把图片让给官方插件，本插件只管音频/视频；
 *            官方插件没装 / 没启用时，本插件自己处理图片（独立可用）。
 *   'always' 图片也由本插件上传（此时不要同时开官方插件，否则一张图会被传两次）。
 *   'never'  完全不处理图片，只做音频 / 视频（永远不会和官方插件冲突）。
 */

// 官方插件在 Obsidian 里的 id（用于 auto 模式探测）。
// 原版是 obsidian-image-auto-upload-plugin，另收录了社区里常见的 fork id。
const OFFICIAL_PLUGIN_IDS = ['obsidian-image-auto-upload-plugin', 'image-auto-upload'];

// 文件没有扩展名时（例如剪贴板里的 blob），用 MIME 反推扩展名
const MIME_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'audio/ogg': '.ogg',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
};

/* =============================================================================
 * 二、工具函数
 * ========================================================================== */

/** 取小写扩展名（不带点），没有则返回空串 */
function getExtension(name) {
  const m = /\.([a-z0-9]{1,8})$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

/** 判断文件类型：返回 'image' / 'audio' / 'video' / null */
function getMediaKind(file) {
  const ext = getExtension(file && file.name);
  if (IMAGE_EXTS.indexOf(ext) !== -1) return 'image';
  if (AUDIO_EXTS.indexOf(ext) !== -1) return 'audio';
  if (VIDEO_EXTS.indexOf(ext) !== -1) return 'video';

  // 扩展名不认识时再用 MIME 兜底（例如 image/svg+xml、video/quicktime）
  const mime = ((file && file.type) || '').toLowerCase();
  if (mime.indexOf('image/') === 0) return 'image';
  if (mime.indexOf('audio/') === 0) return 'audio';
  if (mime.indexOf('video/') === 0) return 'video';
  return null;
}

/** 从 ClipboardEvent.clipboardData / DragEvent.dataTransfer 里取出文件列表 */
function collectFiles(data) {
  const out = [];
  if (!data) return out;

  const files = data.files;
  if (files && files.length) {
    for (let i = 0; i < files.length; i++) out.push(files[i]);
    return out;
  }
  // 个别场景 files 为空、只有 items（例如从某些截图工具 / 网页拖拽）
  const items = data.items;
  if (items && items.length) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item && item.kind === 'file' && typeof item.getAsFile === 'function') {
        const f = item.getAsFile();
        if (f) out.push(f);
      }
    }
  }
  return out;
}

/** 生成上传用的文件名：补扩展名 + 去掉会破坏 multipart 头的字符 */
function makeFileName(file, index) {
  let name = ((file && file.name) || '').trim();
  if (!name) name = 'pasted-' + Date.now() + '-' + (index + 1);

  if (!getExtension(name)) {
    const ext = MIME_EXT[((file && file.type) || '').toLowerCase()] || '';
    if (ext) name += ext;
  }
  return name.replace(/["\r\n]/g, '_');
}

/** 同一批文件重名时追加 -2、-3，避免云端互相覆盖 */
function uniqueName(name, usedNames) {
  if (!usedNames.has(name)) {
    usedNames.add(name);
    return name;
  }
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let n = 2;
  let candidate = base + '-' + n + ext;
  while (usedNames.has(candidate)) {
    n += 1;
    candidate = base + '-' + n + ext;
  }
  usedNames.add(candidate);
  return candidate;
}

/** 短随机串，用来拼唯一的占位符 */
function randomId() {
  return Math.random().toString(36).slice(2, 8);
}

/** 按类型生成插入正文的最终内容 */
function buildMarkup(kind, url) {
  if (kind === 'image') {
    // URL 里如果有空格或括号，用 <> 包起来，Markdown 才能正确识别
    const safe = /[\s()<>]/.test(url) ? '<' + url.replace(/>/g, '%3E') + '>' : url;
    return '![](' + safe + ')';
  }
  const attr = String(url).replace(/"/g, '&quot;');
  if (kind === 'audio') return '<audio controls src="' + attr + '"></audio>';
  return '<video controls width="100%" src="' + attr + '"></video>';
}

/**
 * 取文件的本地绝对路径。
 * Electron 32+ 已经移除了 File.path，必须用 webUtils.getPathForFile(file)。
 * 只有在桌面端（拖拽进来的文件）才有值，剪贴板里的 blob 拿不到。
 */
function getLocalPathOfFile(file) {
  try {
    if (file && typeof file.path === 'string' && file.path) return file.path;
    const { webUtils } = require('electron');
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      return webUtils.getPathForFile(file) || '';
    }
  } catch (e) {
    // 非 Electron 环境或 API 不存在，忽略
  }
  return '';
}

/* =============================================================================
 * 三、PicList 接口通信
 * ========================================================================== */

/**
 * 解析 PicList 返回内容。
 * 成功：{ success: true, result: ["https://..."], fullResult: [...] }
 * 失败：{ success: false, message: "..." }
 */
function parsePicListResponse(res) {
  if (!res) throw new Error('PicList 无响应');
  if (res.status < 200 || res.status >= 300) {
    throw new Error('PicList 返回 HTTP ' + res.status);
  }

  let data = null;
  try {
    data = res.json; // Obsidian 已自动解析 JSON
  } catch (e) {
    data = null;
  }
  if (!data) {
    try {
      data = JSON.parse(res.text);
    } catch (e2) {
      throw new Error('PicList 返回的内容不是合法 JSON');
    }
  }
  if (!data) throw new Error('PicList 返回内容为空');

  if (data.success === false) {
    throw new Error(data.message || data.msg || 'PicList 上传失败');
  }

  const result = data.result !== undefined ? data.result : data.data;
  const url = Array.isArray(result) ? result[0] : typeof result === 'string' ? result : null;
  if (!url) throw new Error('PicList 没有返回文件 URL');
  return url;
}

/**
 * 【主路径】把文件二进制以 multipart/form-data 发给 PicList。
 *
 * requestUrl 的 body 只支持 string / ArrayBuffer，传 FormData 对象是无效的，
 * 所以这里手工拼报文（和 Image Auto Upload 的 payloadGenerator 同一思路）：
 *
 *   --boundary\r\n
 *   Content-Disposition: form-data; name="list"; filename="xxx.mp4"\r\n
 *   Content-Type: video/mp4\r\n
 *   \r\n
 *   <文件二进制>\r\n
 *   --boundary--\r\n
 */
async function uploadOneFile(file, fileName, uploadUrl) {
  const boundary =
    '----ObsidianPicList' + Date.now().toString(16) + Math.random().toString(16).slice(2, 10);
  const encoder = new TextEncoder();

  const head = encoder.encode(
    '--' + boundary + '\r\n' +
      'Content-Disposition: form-data; name="' + MULTIPART_FIELD + '"; filename="' + fileName + '"\r\n' +
      'Content-Type: ' + (file.type || 'application/octet-stream') + '\r\n\r\n'
  );
  const tail = encoder.encode('\r\n--' + boundary + '--\r\n');

  // 音视频可能几十上百 MB；PicList 在本机，直接读进内存发送即可
  const content = new Uint8Array(await file.arrayBuffer());

  const body = new Uint8Array(head.length + content.length + tail.length);
  body.set(head, 0);
  body.set(content, head.length);
  body.set(tail, head.length + content.length);

  const res = await requestUrl({
    url: uploadUrl,
    method: 'POST',
    // boundary 必须和报文里的一致，否则 PicList 解析不出文件
    contentType: 'multipart/form-data; boundary=' + boundary,
    body: body.buffer, // ArrayBuffer，不能传 FormData
    throw: false, // 非 2xx 不抛异常，统一交给 parsePicListResponse 处理
  });

  return parsePicListResponse(res);
}

/**
 * 【备用路径】PicList 也能直接读本地路径：POST JSON { list: ["C:\\...\\a.mp4"] }。
 * 拖拽进来的文件有真实路径，multipart 失败时可以走这条路（省一次大文件传输）。
 */
async function uploadByLocalPath(localPath, uploadUrl) {
  const res = await requestUrl({
    url: uploadUrl,
    method: 'POST',
    contentType: 'application/json',
    body: JSON.stringify({ list: [localPath] }),
    throw: false,
  });
  return parsePicListResponse(res);
}

/* =============================================================================
 * 四、插件主体
 * ========================================================================== */

class MultimediaAutoUploadPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    // editor-paste / editor-drop 是 Obsidian 官方事件：
    // 事件回调里 evt.preventDefault() 就能阻止 Obsidian 的默认处理
    // （默认处理 = 把文件存进附件目录并插入 ![[文件名]]）。
    this.registerEvent(
      this.app.workspace.on('editor-paste', (evt, editor, view) => {
        this.onEditorPaste(evt, editor, view);
      })
    );

    this.registerEvent(
      this.app.workspace.on('editor-drop', (evt, editor, view) => {
        this.onEditorDrop(evt, editor, view);
      })
    );

    // 注册设置面板：这样「设置 → 第三方插件」左侧才会出现本插件的入口
    this.addSettingTab(new MultimediaSettingTab(this.app, this));

    console.log(
      '[multimedia-auto-upload] loaded | endpoint =', this.settings.uploadUrl,
      '| image mode =', this.settings.imageMode
    );
  }

  /* ------------------------- 设置读写 ------------------------- */

  async loadSettings() {
    // Object.assign 到新对象，避免缺字段时把默认值对象本身改掉
    this.settings = Object.assign({}, DEFAULT_SETTINGS, (await this.loadData()) || {});
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  onunload() {
    // 事件都通过 registerEvent 注册，Obsidian 会自动解绑
    console.log('[multimedia-auto-upload] unloaded');
  }

  /* ------------------------- 事件拦截 ------------------------- */

  /** 粘贴：剪贴板里是图片 / 音视频时接管 */
  onEditorPaste(evt, editor, view) {
    if (evt.defaultPrevented) return; // 已被其它插件处理，放行

    const files = collectFiles(evt.clipboardData);
    const media = this.pickMediaFiles(files);
    if (!media) return;
    if (media.length === 0) return; // 不是音视频/图片，保持 Obsidian 默认粘贴

    // ★ 关键：阻止 Obsidian 把文件写进附件目录并插入本地内链
    evt.preventDefault();

    this.handleFiles(editor, media, this.resolveSourcePath(view)).catch((err) => {
      console.error('[multimedia-auto-upload] 粘贴处理失败', err);
    });
  }

  /** 拖拽：落到编辑器里的文件是音视频/图片时接管 */
  onEditorDrop(evt, editor, view) {
    if (evt.defaultPrevented) return;
    // Ctrl（macOS 上 Cmd）拖拽 = 明确要求本地保存，不上传
    if (evt.ctrlKey || evt.metaKey) return;

    const files = collectFiles(evt.dataTransfer);
    const media = this.pickMediaFiles(files);
    if (!media) return;
    if (media.length === 0) return;

    // ★ 关键：同样在这里掐断，Obsidian 就不会生成 ![[文件名]]，
    //   所以不需要「上传完再删除本地内链」这种事后补救。
    evt.preventDefault();

    this.handleFiles(editor, media, this.resolveSourcePath(view)).catch((err) => {
      console.error('[multimedia-auto-upload] 拖拽处理失败', err);
    });
  }

  /**
   * 从文件列表里挑出本插件要接管的文件。
   * 规则：
   *   1) 只要有「不属于图片/音频/视频」的文件（比如 PDF），整体放行，
   *      交给 Obsidian 原本的本地保存，避免把不支持的文件吞掉；
   *   2) 图片按 IMAGE_MODE 决定要不要接管：
   *      - 官方 Image Auto Upload 已启用时让给它（返回 null，不 preventDefault，
   *        事件会继续传到它的监听器上，所以不会重复上传）；
   *      - 否则自己处理。
   */
  pickMediaFiles(files) {
    if (!files || files.length === 0) return null;

    const allowImage = this.shouldHandleImages();
    const media = [];

    for (let i = 0; i < files.length; i++) {
      const kind = getMediaKind(files[i]);
      if (!kind) return null; // 含不支持的类型 → 整批放行
      if (kind === 'image' && !allowImage) return null; // 图片交给官方插件 / Obsidian
      media.push(files[i]);
    }
    return media.length ? media : null;
  }

  /** 根据设置里的 imageMode 判断当前是否由本插件处理图片 */
  shouldHandleImages() {
    const mode = this.settings.imageMode;
    if (mode === 'always') return true;
    if (mode === 'never') return false;
    // 'auto'：官方插件在位就让位
    return !this.isOfficialPluginEnabled();
  }

  /**
   * 探测官方 Image Auto Upload 插件是否已启用。
   * 用 Obsidian 的内部 API（app.plugins），这是社区插件之间互相检测的通用做法。
   * 注意：是在每次事件里实时判断，所以运行中启用/停用官方插件都能立刻生效。
   */
  isOfficialPluginEnabled() {
    try {
      const plugins = this.app.plugins;
      if (!plugins) return false;
      for (let i = 0; i < OFFICIAL_PLUGIN_IDS.length; i++) {
        const id = OFFICIAL_PLUGIN_IDS[i];
        // enabledPlugins 是 Set<string>；plugins 是 { id: 实例 }
        if (plugins.enabledPlugins && typeof plugins.enabledPlugins.has === 'function') {
          if (plugins.enabledPlugins.has(id)) return true;
        }
        if (plugins.plugins && plugins.plugins[id]) return true;
      }
    } catch (e) {
      // 内部 API 变动时静默降级为「未启用」
    }
    return false;
  }

  /** 取当前笔记路径，用于解析附件目录（"./assets" 这类相对配置） */
  resolveSourcePath(view) {
    if (view && view.file && view.file.path) return view.file.path;
    const active = this.app.workspace.getActiveFile();
    return active ? active.path : '';
  }

  /* ------------------------- 上传 + 替换 ------------------------- */

  /**
   * 核心流程：
   *   1) 先为每个文件同步插入占位符（保证顺序和插入位置）；
   *   2) 逐个上传，成功就把占位符替换成云端链接；
   *   3) 失败弹 Notice，并把文件按 Obsidian 的方式存到本地附件目录，
   *      占位符替换成本地内链 ![[路径]]。
   */
  async handleFiles(editor, files, sourcePath) {
    const usedNames = new Set();

    // ---- 步骤 1：同步插入占位符（这一步必须在任何 await 之前完成）----
    const tasks = files.map((file, index) => {
      const placeholder = PLACEHOLDER_PREFIX + randomId() + ']()';
      const name = uniqueName(makeFileName(file, index), usedNames);
      // 每个占位符后跟一个换行，替换后自然独占一行
      editor.replaceSelection(placeholder + '\n');
      return {
        file: file,
        name: name,
        kind: getMediaKind(file),
        placeholder: placeholder,
      };
    });

    const total = tasks.length;
    // 第二个参数 0：不自动消失，上传结束后手动 hide
    const notice = new Notice(total === 1 ? '正在上传…' : '正在上传 1/' + total + '…', 0);

    try {
      for (let i = 0; i < total; i++) {
        const task = tasks[i];
        notice.setMessage('正在上传 (' + (i + 1) + '/' + total + ')：' + task.name);

        let url = null;
        let lastError = null;

        // 主路径：multipart 传二进制
        try {
          url = await uploadOneFile(task.file, task.name, this.settings.uploadUrl);
        } catch (err) {
          lastError = err;
          // 备用路径：拖进来的文件有本地路径，让 PicList 自己去读
          const localPath = getLocalPathOfFile(task.file);
          if (localPath) {
            try {
              url = await uploadByLocalPath(localPath, this.settings.uploadUrl);
              lastError = null;
            } catch (err2) {
              lastError = err2;
            }
          }
        }

        if (url) {
          this.replaceFirst(editor, task.placeholder, buildMarkup(task.kind, url));
          continue;
        }

        // ---- 上传失败：提示 + 退回本地保存 ----
        console.error('[multimedia-auto-upload] 上传失败：', task.name, lastError);
        new Notice('上传失败：' + task.name + '\n' + ((lastError && lastError.message) || ''));

        const savedPath = await this.saveLocally(task.file, task.name, sourcePath);
        // 占位符替换成本地内链（和 Obsidian 默认行为一致），或一个醒目的失败标记
        this.replaceFirst(editor, task.placeholder, savedPath ? '![[' + savedPath + ']]' : '⚠️ 上传失败');
      }
    } finally {
      notice.hide();
    }
  }

  /**
   * 按占位符查找并替换（占位符方案的核心）。
   * 之所以不用「事件发生时记下的光标坐标」，是因为上传期间用户可能：
   *   - 继续打字、移动光标、滚动、切换标签页、撤销修改……
   * 那时坐标早就失效了，按唯一占位符查找才是最稳的。
   * 如果占位符被用户手动删掉了，就退化为在光标处插入。
   */
  replaceFirst(editor, target, replacement) {
    try {
      const lines = editor.getValue().split('\n');
      for (let i = 0; i < lines.length; i++) {
        const ch = lines[i].indexOf(target);
        if (ch !== -1) {
          editor.replaceRange(replacement, { line: i, ch: ch }, { line: i, ch: ch + target.length });
          return true;
        }
      }
      // 占位符不见了：直接插到光标处，至少不丢内容
      editor.replaceSelection(replacement);
      return false;
    } catch (err) {
      console.error('[multimedia-auto-upload] 替换占位符失败：', err);
      return false;
    }
  }

  /** 上传失败时的兜底：按 Obsidian 的「新附件默认位置」设置保存到本地 */
  async saveLocally(file, name, sourcePath) {
    try {
      let path;
      try {
        // 由 Obsidian 按附件目录设置算出路径，并自动去重（不会覆盖已有文件）
        path = await this.app.fileManager.getAvailablePathForAttachment(name, sourcePath || undefined);
      } catch (e) {
        // 老版本 / 异常兜底：放仓库根目录，加时间戳避免重名
        path = 'pasted-' + Date.now() + '-' + name;
      }

      // 附件目录可能尚未创建
      const dir = path.split('/').slice(0, -1).join('/');
      if (dir && !this.app.vault.getAbstractFileByPath(dir)) {
        try {
          await this.app.vault.createFolder(dir);
        } catch (e2) {
          // 目录已存在等情况，忽略
        }
      }

      await this.app.vault.createBinary(path, await file.arrayBuffer());
      return path;
    } catch (err) {
      console.error('[multimedia-auto-upload] 本地保存失败：', name, err);
      new Notice('本地保存失败：' + name);
      return null;
    }
  }

  /* ------------------------- 设置面板用的辅助方法 ------------------------- */

  /**
   * 设置面板里的「测试连接」：向 PicList 发心跳请求。
   * 上传地址是 .../upload，心跳地址是 .../heartbeat（PicList 两者都提供）。
   */
  async testConnection() {
    const uploadUrl = (this.settings.uploadUrl || DEFAULT_SETTINGS.uploadUrl).replace(/\/+$/, '');
    const heartbeatUrl = uploadUrl.replace(/\/upload$/i, '') + '/heartbeat';

    try {
      const res = await requestUrl({ url: heartbeatUrl, method: 'GET', throw: false });
      let data = null;
      try {
        data = res.json;
      } catch (e) {
        data = null;
      }
      if (res.status !== 200 || !data || data.success === false) {
        return { ok: false, message: '服务无响应（HTTP ' + res.status + '）' };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, message: (err && err.message) || '无法连接 127.0.0.1' };
    }
  }
}

/* =============================================================================
 * 五、设置面板
 *   —— 调用 addSettingTab 注册后，「设置 → 第三方插件」左侧才会出现本插件入口。
 *      没有这一步，插件只能出现在「已安装插件」列表里，左侧不会有配置页。
 * ========================================================================== */

class MultimediaSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl('h2', { text: 'Multimedia Auto Upload' });

    // ---- 1. 接口地址 ----
    new Setting(containerEl)
      .setName('PicList 上传地址')
      .setDesc('PicList 内置服务的上传接口，默认 http://127.0.0.1:36677/upload。改完立即生效，不需要重启。')
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.uploadUrl)
          .setValue(this.plugin.settings.uploadUrl)
          .onChange(async (value) => {
            const v = (value || '').trim();
            this.plugin.settings.uploadUrl = v || DEFAULT_SETTINGS.uploadUrl;
            await this.plugin.saveSettings();
          })
      );

    // ---- 2. 图片处理策略 ----
    new Setting(containerEl)
      .setName('图片处理策略')
      .setDesc(
        'auto：检测到官方 Image Auto Upload 已启用时，把图片让给它，本插件只处理音频/视频；' +
          'always：图片也由本插件上传（此时不要再开官方插件，否则一张图会被传两次）；' +
          'never：永远只处理音频/视频。'
      )
      .addDropdown((dd) =>
        dd
          .addOption('auto', 'auto（与官方插件共存，推荐）')
          .addOption('always', 'always（图片也归本插件）')
          .addOption('never', 'never（只做音视频）')
          .setValue(this.plugin.settings.imageMode)
          .onChange(async (value) => {
            this.plugin.settings.imageMode = value;
            await this.plugin.saveSettings();
            this.display(); // 刷新下面「当前生效状态」那一行
          })
      );

    // ---- 3. 当前生效状态（只读）----
    const officialEnabled = this.plugin.isOfficialPluginEnabled();
    const handlesImages = this.plugin.shouldHandleImages();
    const status = [
      officialEnabled ? '官方 Image Auto Upload：已启用' : '官方 Image Auto Upload：未启用',
      handlesImages ? '图片：由本插件上传' : '图片：不由本插件上传',
      '音频 / 视频：始终由本插件上传',
    ];

    new Setting(containerEl).setName('当前生效状态').setDesc(status.join(' · '));

    // ---- 4. 测试连接 ----
    new Setting(containerEl)
      .setName('测试连接')
      .setDesc('向 PicList 发一次心跳请求，确认服务是否在运行。')
      .addButton((btn) =>
        btn
          .setButtonText('测试连接')
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true).setButtonText('测试中…');
            const result = await this.plugin.testConnection();
            btn.setDisabled(false).setButtonText('测试连接');
            new Notice(result.ok ? '✅ PicList 连接正常' : '❌ 连接失败：' + result.message);
          })
      );

    // ---- 5. 恢复默认 ----
    new Setting(containerEl).setName('恢复默认').addButton((btn) =>
      btn
        .setButtonText('重置')
        .setWarning()
        .onClick(async () => {
          this.plugin.settings = Object.assign({}, DEFAULT_SETTINGS);
          await this.plugin.saveSettings();
          this.display();
          new Notice('已恢复默认设置');
        })
    );

    // ---- 6. 说明文字 ----
    containerEl.createEl('p', {
      text:
        '支持的格式 —— 图片：png / jpg / jpeg / gif / webp / bmp / svg / avif；' +
        '音频：mp3 / wav / m4a / aac / flac / ogg / opus；' +
        '视频：mp4 / webm / mov / mkv / m4v / avi。',
      cls: 'setting-item-description',
    });

    containerEl.createEl('p', {
      text:
        '上传失败时（PicList 未启动等），插件会弹出提示，并按 Obsidian 的「新附件默认位置」把文件保存到本地，' +
        '插入 ![[路径]]，行为和原生一致。',
      cls: 'setting-item-description',
    });
  }
}

module.exports = MultimediaAutoUploadPlugin;
