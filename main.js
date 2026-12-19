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

const Obsidian = require('obsidian');
const {
  Plugin,
  PluginSettingTab,
  Setting: BaseSetting,
  Notice: BaseNotice,
  Modal,
  Menu: BaseMenu,
  MarkdownView,
  TFile,
  normalizePath,
  requestUrl,
} = Obsidian;

/* =============================================================================
 * 一·B、界面语言（i18n）
 *   - 设置里可选 自动 / 简体中文 / English
 *   - 中文原文是 key，英文通过 EN_TEXT / EN_PATTERNS / EN_FRAGMENTS 翻译
 *   - Notice / Setting / Menu 做了轻量包装，自动翻译其中的文案
 * ========================================================================== */

let UI_LANG = 'zh';

function detectUiLanguage(pref) {
  if (pref === 'zh' || pref === 'en') return pref;
  try {
    const m = window.moment && typeof window.moment.locale === 'function' ? window.moment.locale() : '';
    if (m) return /^zh/i.test(m) ? 'zh' : 'en';
  } catch (e) {}
  try {
    const l = (typeof localStorage !== 'undefined' && localStorage.getItem('language')) || (typeof navigator !== 'undefined' && navigator.language) || 'en';
    return /^zh/i.test(l) ? 'zh' : 'en';
  } catch (e) {
    return 'en';
  }
}

const EN_TEXT = {
  // ---- 命令 ----
  '上传当前笔记的本地附件到云端': 'Upload local attachments in current note to cloud',
  '上传整个仓库的本地附件到云端': 'Upload all local attachments in vault to cloud',
  '重新签发私有链接（当前笔记）': 'Refresh private links (current note)',
  '替换旧图床链接（当前笔记）': 'Rewrite legacy image-host links (current note)',
  '替换整个仓库的旧图床链接': 'Rewrite legacy image-host links (whole vault)',
  '批量旋转当前笔记的图片': 'Batch rotate images in current note',
  '清理云端未被引用的对象（死链）': 'Clean up unreferenced cloud objects (dead links)',
  '刷新整个仓库即将过期的链接': 'Refresh expiring links across the vault',
  '锁定主密码（清除内存中的密钥）': 'Lock master password (clear keys from memory)',
  '解锁主密码': 'Unlock master password',
  '清理未完成的分片上传': 'Clean up unfinished multipart uploads',

  // ---- 菜单 ----
  '编辑图片（旋转 / 裁剪）': 'Edit image (rotate / crop)',
  '复制云端链接': 'Copy cloud link',
  '复制图片': 'Copy image',
  '另存为…': 'Save as…',
  '保存到笔记库': 'Save to vault',
  '重置大小': 'Reset size',
  '移除图片': 'Remove image',
  '移除视频': 'Remove video',
  '移除音频': 'Remove audio',
  '移除媒体': 'Remove media',
  '图片': 'image',
  '视频': 'video',
  '音频': 'audio',
  '媒体': 'media',

  // ---- 设置页 ----
  '界面语言': 'Interface language',
  '自动（跟随 Obsidian）': 'Auto (follow Obsidian)',
  '简体中文': '简体中文',
  'English': 'English',
  '上传方式': 'Upload provider',
  'PicList：调用本机 PicList 服务。S3 兼容存储：内置上传，支持 S3 / R2 / MinIO。阿里云 OSS：原生签名，支持 V1/V4、自定义域名和签名链接续期。':
    'PicList: call the local PicList service. S3-compatible storage: built-in upload for S3 / R2 / MinIO. Alibaba Cloud OSS: native signing with V1/V4, custom domains and renewing signed links.',
  'PicList 本地服务': 'PicList local service',
  'S3 兼容存储（内置上传）': 'S3-compatible storage (built in)',
  '阿里云 OSS（原生签名）': 'Alibaba Cloud OSS (native signing)',
  '访问方式': 'Access mode',
  '私有：用 V1/V4 URL 签名访问，桶保持私有。公开读：桶允许匿名读，链接不带签名。':
    'Private: access with V1/V4 signed URLs, bucket stays private. Public read: bucket allows anonymous read and links have no signature.',
  '私有（URL 签名）': 'Private (signed URL)',
  '公开读（永久链接）': 'Public read (permanent links)',
  '签名版本': 'Signature version',
  'V4（OSS4-HMAC-SHA256）：更安全，阿里云推荐，有效期最长 7 天。V1：旧版 HMAC-SHA1 签名，兼容已有链接，有效期可设很长。':
    'V4 (OSS4-HMAC-SHA256): stronger and recommended by Alibaba Cloud; signed URLs last up to 7 days. V1: legacy HMAC-SHA1, compatible with old links and long expiry.',
  'V4（推荐）': 'V4 (recommended)',
  'V1（兼容）': 'V1 (legacy)',
  '地域 Region（V4）': 'Region (V4)',
  'Bucket 所在地域，例如 cn-hongkong、cn-hangzhou、cn-shanghai；使用标准 aliyuncs 域名时可自动识别。':
    'Region of the bucket, e.g. cn-hongkong, cn-hangzhou, cn-shanghai. Automatically detected for standard aliyuncs endpoints.',
  '签名有效期（小时）': 'Signature validity (hours)',
  '默认 24 小时。V4 最长 7 天（168 小时），靠渲染时签名和自动续期保持可用。':
    'Default 24 hours. V4 allows up to 7 days (168 hours); render-time signing and auto refresh keep links usable.',
  '默认 24 小时。链接很短命，但下面两个开关会让它"用起来不过期"。':
    'Default 24 hours. Links are short-lived, but the two switches below make them feel permanent.',
  'V4 最长 168 小时（7 天）；V1 可以设得很长。链接很短命时靠下面的渲染时签名和自动续期保持可用。':
    'V4 allows up to 168 hours (7 days); V1 can be much longer. Short-lived links are kept usable by render-time signing and auto refresh below.',
  '渲染时重新签名': 'Re-sign at render time',
  '显示图片/视频的瞬间现签一个地址，笔记里存的是旧签名也没关系。推荐开启。':
    'Signs a fresh URL whenever an image/video is displayed, so stale signatures stored in notes do not matter. Recommended.',
  '自动续期（打开的笔记）': 'Auto refresh (open notes)',
  '每 30 分钟把已打开且未在编辑中的笔记里即将过期的链接重签并写回（文件层改写，不移动光标）。可用命令「刷新整个仓库即将过期的链接」手动扫全仓库。':
    'Every 30 minutes, re-signs expiring links in open notes that are not being edited (file-layer rewrite, cursor never moves). Run the vault-wide refresh command to scan every note.',
  '访问地址': 'Access URL',
  '自定义域名或默认域名，例：https://cdn.example.com；上传和读取都用它。':
    'Custom domain or default bucket domain, e.g. https://cdn.example.com. Used for uploads and reads.',
  'Bucket': 'Bucket',
  '桶名。即使是自定义域名，签名里也需要它。': 'Bucket name. Required for signing even when using a custom domain.',
  'Access Key ID': 'Access Key ID',
  'RAM 子账号的 AccessKey': 'AccessKey of a RAM sub-account',
  'Access Key Secret': 'Access Key Secret',
  '明文保存在 data.json，请用最小权限的密钥': 'Saved in data.json (or encrypted with the master password). Use a minimal-permission key.',
  '对象名前缀': 'Object key prefix',
  '相当于目录，默认 obsidian': 'Folder-like prefix, default obsidian',
  '公开访问前缀': 'Public URL prefix',
  '留空则使用上面的访问地址': 'Leave empty to use the access URL above',
  '旧图床前缀（可选）': 'Legacy image-host prefix (optional)',
  '用于「替换旧图床链接」命令，例如 https://old-cdn.example.com': 'Used by the legacy link rewrite commands, e.g. https://old-cdn.example.com',
  '分片上传阈值（MB，0 = 关闭）': 'Multipart threshold (MB, 0 = off)',
  '文件大于等于该大小时改用分片上传，支持进度、取消和断点续传（取消/失败后再次粘贴同一文件会从已上传的分片继续）。默认 8。':
    'Files at or above this size use multipart upload with progress, cancel and resume (pasting the same file again after cancel/failure resumes uploaded parts). Default 8.',
  '分片大小（MB，1-512）': 'Part size (MB, 1-512)',
  '每个分片的大小，默认 8 MB；片数超过 10000 时会自动增大。': 'Size of each part, default 8 MB; automatically increased if more than 10000 parts are needed.',
  '覆盖前备份原图': 'Back up original before overwrite',
  '旋转、裁剪、批量旋转覆盖云端图片前，把当前原图另存到 _originals/<key>。推荐开启。':
    'Before rotate, crop or batch rotate overwrites a cloud image, save the current original to _originals/<key>. Recommended.',
  '上传前压缩图片': 'Compress images before upload',
  '按质量压缩 JPG/WebP（PNG 不转格式时仅缩放/去 EXIF；GIF、SVG 不处理）。仅 OSS 模式生效，也作用于「本地附件上传」。':
    'Compress JPG/WebP by quality (PNG is only scaled/EXIF-stripped; GIF and SVG untouched). OSS only; also applies to local attachment uploads.',
  '图片质量（1-100）': 'Image quality (1-100)',
  '压缩或转 WebP 时使用，默认 82。': 'Used when compressing or converting to WebP, default 82.',
  '最大宽度（px，0 = 不限制）': 'Max width (px, 0 = unlimited)',
  '超过时等比缩小；和压缩/转 WebP 一起生效。': 'Larger images are scaled down proportionally; works with compression / WebP.',
  '上传前转成 WebP': 'Convert to WebP before upload',
  '体积更小（扩展名会一起改为 .webp）；带动画的内容不要开启。': 'Smaller files (extension also becomes .webp); do not enable for animated images.',
  '上传前去 EXIF（含 GPS）': 'Strip EXIF (including GPS) before upload',
  '重新编码图片以移除 EXIF 等元数据（PNG/JPG/WebP/BMP；GIF、SVG 不处理）。': 'Re-encodes images to remove EXIF metadata (PNG/JPG/WebP/BMP; GIF and SVG untouched).',
  '公开读：桶允许公共读（或前面挂了 CDN），链接永久有效。私有：桶保持私有，插入的是带密钥签名的预签名链接，最长 7 天。':
    'Public: bucket allows public read (or sits behind a CDN), links never expire. Private: bucket stays private and presigned links (SigV4, max 7 days) are inserted.',
  '公开读（永久链接）': 'Public (permanent links)',
  '私有（预签名链接）': 'Private (presigned links)',
  '链接有效期（天）': 'Link validity (days)',
  'SigV4 预签名上限为 7 天。过期后运行命令「重新签发私有链接（当前笔记）」即可续期。':
    'SigV4 presign limit is 7 days. Run "Refresh private links (current note)" to renew.',
  '例如 https://cdn.example.com 或 R2 的 https://pub-xxxx.r2.dev。留空则直接用桶地址（要求桶允许公共读）。':
    'For example https://cdn.example.com or R2 https://pub-xxxx.r2.dev. Leave empty to use the bucket URL (requires public read).',
  'MinIO / R2 / B2 一般保持开启；AWS S3 可以关闭，改用虚拟主机风格（bucket.s3.region.amazonaws.com）。':
    'Keep on for MinIO / R2 / B2; turn off for AWS S3 virtual-host style (bucket.s3.region.amazonaws.com).',
  'PicList 上传地址': 'PicList upload URL',
  'PicList 内置服务的上传接口，默认 http://127.0.0.1:36677/upload。改完立即生效，不需要重启。':
    'Upload endpoint of the built-in PicList server, default http://127.0.0.1:36677/upload. Applies immediately.',
  '主密码加密': 'Master password encryption',
  '当前未加密：AccessKey ID / Secret 以明文保存在 data.json。设置主密码后会改用 AES-GCM 加密，启动时需要解锁。':
    'Not encrypted: AccessKey ID / Secret are stored in plain text in data.json. Set a master password to encrypt them with AES-GCM; you will unlock on startup.',
  '已加密（当前已锁定）：AccessKey 已加密保存，请解锁后才能上传。':
    'Encrypted (locked): AccessKeys are stored encrypted; unlock before uploading.',
  '已加密（当前已解锁）：AccessKey 只在内存中明文存在，写入 data.json 时使用 AES-GCM 加密。':
    'Encrypted (unlocked): AccessKeys exist in memory only and are encrypted with AES-GCM when written to data.json.',
  '设置主密码': 'Set master password',
  '修改主密码': 'Change master password',
  '立即锁定': 'Lock now',
  '移除加密': 'Remove encryption',
  '解锁': 'Unlock',
  '图片处理策略': 'Image handling strategy',
  'auto：检测到官方 Image Auto Upload 已启用时，把图片让给它，本插件只处理音频/视频；always：图片也由本插件上传（此时不要再开官方插件，否则一张图会被传两次）；never：永远只处理音频/视频。':
    'auto: hand images to the official Image Auto Upload plugin when enabled and only handle audio/video here; always: upload images here too (do not enable the official plugin); never: only handle audio/video.',
  'auto（与官方插件共存，推荐）': 'auto (coexist with official plugin, recommended)',
  'always（图片也归本插件）': 'always (handle images here too)',
  'never（只做音视频）': 'never (audio/video only)',
  '当前生效状态': 'Current status',
  '测试连接': 'Test connection',
  '真实上传一个几十字节的测试对象，验证访问地址、桶名、密钥和写权限。': 'Uploads a tiny test object to verify the access URL, bucket, keys and write permission.',
  '真实上传一个几十字节的测试对象，验证 Endpoint、Region、密钥和写权限。': 'Uploads a tiny test object to verify the Endpoint, Region, keys and write permission.',
  '向 PicList 发一次心跳请求，确认服务是否在运行。': 'Sends a heartbeat request to PicList to confirm it is running.',
  '测试': 'Test',
  '测试中…': 'Testing…',
  '连接正常': 'Connection OK',
  '失败：': 'Failed: ',
  '恢复默认': 'Restore defaults',
  '重置': 'Reset',
  '已恢复默认设置': 'Default settings restored',
  '已恢复默认设置（主密码加密保持不变）': 'Default settings restored (master password encryption kept)',

  // ---- 提示 / 通知 ----
  '尚未设置主密码': 'No master password is set',
  '已锁定主密码': 'Master password locked',
  '已解锁': 'Unlocked',
  '已经解锁': 'Already unlocked',
  '请先解锁当前主密码': 'Unlock the current master password first',
  '请先解锁再移除主密码': 'Unlock before removing the master password',
  '已修改主密码': 'Master password changed',
  '已启用主密码加密': 'Master password encryption enabled',
  '已移除主密码加密（密钥将以明文保存在 data.json）': 'Encryption removed (keys will be saved in plain text in data.json)',
  '已锁定：请先在插件设置里输入主密码解锁，或运行命令「解锁主密码」':
    'Locked: unlock with the master password in plugin settings or run the "Unlock master password" command',
  '仅 OSS 上传方式可用': 'Only available with the OSS provider',
  '没有未完成的分片上传': 'No unfinished multipart uploads',
  '正在取消未完成的分片上传…': 'Cancelling unfinished multipart uploads…',
  '取消': 'Cancel',
  '上传失败：': 'Upload failed: ',
  '已取消上传': 'Upload cancelled',
  '当前笔记里没有本地媒体附件': 'No local media attachments in the current note',
  '上传本地附件…': 'Uploading local attachments…',
  '写回笔记失败：': 'Failed to write note: ',
  '正在扫描本地附件…': 'Scanning local attachments…',
  '没有找到本地媒体附件': 'No local media attachments found',
  '当前上传方式不需要续期': 'Current provider does not need link renewal',
  '当前笔记里没有需要续期的私有链接': 'No private links to renew in the current note',
  '已重新签发': 'Re-signed ',
  '没有链接被更新': 'No links were updated',
  '当前笔记里没有匹配的旧链接（检查设置里的「旧图床前缀」）': 'No matching legacy links in the current note (check the legacy image-host prefix)',
  '请先在设置里填写「旧图床前缀」': 'Fill in the legacy image-host prefix in settings first',
  '仓库里没有匹配的旧链接': 'No matching legacy links in the vault',
  '开始替换…': 'Rewriting…',
  '正在扫描仓库…': 'Scanning vault…',
  '正在扫描仓库里的链接…': 'Scanning links in vault…',
  '当前不是私有（签名）模式': 'Not in private (signed) mode',
  '没有已过期或 24 小时内过期的链接': 'No expired links or links expiring within 24 hours',
  '正在刷新…': 'Refreshing…',
  '已删除云端对象并从笔记移除': 'Cloud object deleted and removed from note',
  '删除失败：': 'Delete failed: ',
  '请在编辑模式下使用': 'Use this in editor mode',
  '原图备份失败，继续覆盖云端图片': 'Failed to back up the original; overwriting the cloud image anyway',
  '已保存并覆盖云端图片（原图已备份到 _originals/）': 'Saved and overwrote the cloud image (original backed up to _originals/)',
  '已保存并覆盖云端图片': 'Saved and overwrote the cloud image',
  '没找到对应的媒体': 'Matching media not found',
  '这张图没有设置尺寸': 'This image has no size set',
  '已复制链接': 'Link copied',
  '复制失败': 'Copy failed',
  '已复制图片': 'Image copied',
  '复制图片失败': 'Failed to copy image',
  '已开始下载：': 'Download started: ',
  '另存为失败：': 'Save as failed: ',
  '已保存到笔记库：': 'Saved to vault: ',
  '保存到笔记库失败：': 'Failed to save to vault: ',
  '当前笔记里没有 OSS 图片': 'No OSS images in the current note',
  '正在扫描笔记与对象存储…': 'Scanning notes and object storage…',
  '扫描失败：': 'Scan failed: ',
  '正在删除…': 'Deleting…',
  '删除完成：': 'Delete finished: ',
  '批量旋转中…': 'Batch rotating…',
  '批量旋转完成：': 'Batch rotate finished: ',
  '开始上传': 'Start upload',
  '开始刷新': 'Start refresh',
  '开始替换': 'Start rewrite',
  '移除加密': 'Remove encryption',

  // ---- 主密码弹窗 ----
  '主密码': 'Master password',
  '解锁主密码': 'Unlock master password',
  '请输入主密码以解密 AccessKey（AK/SK）。': 'Enter the master password to decrypt the AccessKeys (AK/SK).',
  '设置主密码': 'Set master password',
  '修改主密码': 'Change master password',
  '设置后 AccessKey ID / Secret 会加密保存到 data.json；每次启动 Obsidian 需要输入主密码解锁。忘记密码无法找回。':
    'AccessKey ID / Secret will be encrypted in data.json; Obsidian will ask for the master password on every start. A forgotten password cannot be recovered.',
  '加密保存': 'Encrypt and save',
  '修改并加密': 'Change and encrypt',
  '确认主密码': 'Confirm master password',
  '至少 4 位': 'At least 4 characters',
  '再输入一次': 'Enter again',
  '确定': 'OK',
  '处理中…': 'Working…',
  '两次输入不一致': 'Passwords do not match',
  '主密码至少 4 位': 'Master password must be at least 4 characters',
  '密码错误或数据已损坏': 'Wrong password or corrupted data',
  '取消': 'Cancel',

  // ---- 编辑图片 / 弹窗 ----
  '编辑图片（旋转 / 裁剪）': 'Edit image (rotate / crop)',
  '加载中…': 'Loading…',
  '加载失败：': 'Load failed: ',
  '↺ 左转 90°': '↺ Rotate left 90°',
  '↻ 右转 90°': '↻ Rotate right 90°',
  '⟲ 180°': '⟲ 180°',
  '重置裁剪': 'Reset crop',
  '裁剪比例': 'Crop aspect ratio',
  '锁定后拖拽框选和调整大小都会保持比例；自由 = 不限制。': 'Selection and resizing keep this ratio when locked; Free = unrestricted.',
  '自由': 'Free',
  '1:1 正方形': '1:1 Square',
  '16:9 横屏': '16:9 Landscape',
  '9:16 竖屏': '9:16 Portrait',
  '微调角度（±5° 纠偏）': 'Fine angle (±5° correction)',
  '0° 表示不微调；拖动滑块后图片会按角度旋转，边缘补白。': '0° means no fine rotation; dragging the slider rotates the image and fills edges with white.',
  '↶ 撤销': '↶ Undo',
  '↷ 重做': '↷ Redo',
  '保存并覆盖': 'Save and overwrite',
  '保存中…': 'Saving…',
  '保存失败：': 'Save failed: ',
  '原图': 'Original',
  '保存为': 'Saved as',
  '（已裁剪）': ' (cropped)',
  '；框外拖动重新框选，框内拖动移动，拖边缘/角调整大小': '; drag outside to reselect, inside to move, edges/corners to resize',
  '正在保存…': 'Saving…',
  '移除': 'Remove',
  '对象：': 'Object: ',
  '删除云端对象不可恢复（除非桶开启了版本控制）。': 'Deleting cloud objects cannot be undone (unless bucket versioning is enabled).',
  '仅移除笔记': 'Remove from note only',
  '移除并删除云端': 'Remove and delete from cloud',
  '批量旋转当前笔记的图片': 'Batch rotate images in current note',
  '将旋转这篇笔记里的': 'Rotate ',
  '张 OSS 图片，并覆盖云端对象。': ' OSS images in this note and overwrite the cloud objects.',
  '覆盖前会把原图另存到 _originals/ 备份。': 'The current originals will be backed up to _originals/ first.',
  '当前未开启「覆盖前备份原图」，覆盖后不可恢复。': 'Backup original before overwrite is off; overwrite cannot be undone.',
  '↺ 全部左转 90°': '↺ Rotate all left 90°',
  '↻ 全部右转 90°': '↻ Rotate all right 90°',
  '⟲ 全部 180°': '⟲ All 180°',
  '清理未被引用的云端对象': 'Clean up unreferenced cloud objects',
  '桶里共 ': 'Bucket has ',
  '个对象，其中 ': ' objects, of which ',
  '个没有被任何 Markdown 笔记引用，合计 ': ' are not referenced by any Markdown note, total ',
  '只扫描了笔记里的 OSS 链接；_originals/ 备份目录已排除。取消勾选你不确定的对象，只删除选中的。':
    'Only OSS links in notes were scanned; the _originals/ backup folder is excluded. Uncheck objects you are unsure about and only selected objects are deleted.',
  '全选': 'Select all',
  '全不选': 'Select none',
  '删除选中的 ': 'Delete selected ',
  ' 个对象': ' objects',
  '未选中任何对象': 'Nothing selected',
  '未选中': 'Nothing selected',
  '字节': 'bytes',

  // ---- 错误信息（会出现在 Notice 里）----
  '未填写 Bucket': 'Bucket is missing',
  '未填写 AccessKey ID / Secret': 'AccessKey ID / Secret is missing',
  '未填写 OSS 访问地址': 'OSS access URL is missing',
  '未填写 OSS 地域（Region），V4 签名必填，例如 cn-hongkong': 'OSS Region is required for V4 (e.g. cn-hongkong)',
  '未填写 Endpoint': 'Endpoint is missing',
  '未填写 Access Key ID / Secret Access Key': 'Access Key ID / Secret Access Key is missing',
  '当前不是私有（签名）模式': 'Not in private (signed) mode',
  '主密码已锁定，请先解锁': 'Master password is locked; unlock first',
  '请先解锁': 'Unlock first',
  '请先解锁再移除主密码': 'Unlock before removing the master password',
  '主密码已锁定，请先解锁': 'Master password is locked; unlock first',
  '图片预处理失败，按原图上传': 'Image preprocessing failed; uploading original',
  'Path-style 访问': 'Path-style access',
  '自动：跟随 Obsidian 语言设置；也可以固定为简体中文或 English。': 'Auto follows Obsidian; or fix it to Simplified Chinese / English.',
  '官方 Image Auto Upload：已启用': 'Official Image Auto Upload: enabled',
  '官方 Image Auto Upload：未启用': 'Official Image Auto Upload: disabled',
  '图片：由本插件上传': 'Images: uploaded by this plugin',
  '图片：不由本插件上传': 'Images: not handled by this plugin',
  '未配置桶': 'no bucket configured',
  'S3 服务地址。R2：https://<accountid>.r2.cloudflarestorage.com；MinIO：http://127.0.0.1:9000': 'S3 service endpoint. R2: https://<accountid>.r2.cloudflarestorage.com; MinIO: http://127.0.0.1:9000',
  'R2 填 auto；AWS 填具体区域（如 us-east-1）；MinIO 一般填 us-east-1': 'Use auto for R2; the real region for AWS (e.g. us-east-1); usually us-east-1 for MinIO.',
  '存储桶名称': 'Bucket name',
  '建议使用只有该桶读写权限的密钥': 'Use a key with read/write access to this bucket only',
  '会明文保存在插件目录的 data.json，请务必使用权限最小的密钥': 'Stored in data.json (plain text unless a master password is set); use a minimal-permission key.',
  '相当于目录，可留空。默认 obsidian，上传后对象名形如 obsidian/文件名.mp4': 'Folder-like prefix, optional. Default obsidian; objects become obsidian/filename.mp4.',
  '提示：私有桶的预签名链接只能续期、不能永久化 —— 想长期有效请把桶接到 CDN 或带令牌的网关，然后把地址填进「公开访问前缀」。':
    'Tip: presigned links for private buckets can only be renewed, not made permanent. For permanent links, put a CDN or token gateway in front and fill in "Public URL prefix".',
  '支持的格式 —— 图片：png / jpg / jpeg / gif / webp / bmp / svg / avif；音频：mp3 / wav / m4a / aac / flac / ogg / opus；视频：mp4 / webm / mov / mkv / m4v / avi。':
    'Supported formats — Image: png / jpg / jpeg / gif / webp / bmp / svg / avif; Audio: mp3 / wav / m4a / aac / flac / ogg / opus; Video: mp4 / webm / mov / mkv / m4v / avi.',
  '上传失败时（PicList 未启动、S3 鉴权失败等），插件会弹出提示，并按 Obsidian 的「新附件默认位置」把文件保存到本地，插入 ![[路径]]，行为和原生一致。':
    'When an upload fails (PicList not running, S3 auth failed, etc.), a notice appears and the file is saved locally using Obsidian\'s default attachment location and inserted as ![[path]], just like native behaviour.',
  '上传本地附件': 'Upload local attachments',
  '上传整个仓库的本地附件': 'Upload local attachments in vault',
  '替换旧图床链接': 'Rewrite legacy image-host links',
  '刷新即将过期的链接': 'Refresh expiring links',
  '移除主密码加密': 'Remove master password encryption',
  '移除后 AccessKey ID / Secret 会以明文保存在插件目录的 data.json。': 'After removal, AccessKey ID / Secret will be stored in plain text in data.json.',
  '确定要移除吗？': 'Are you sure you want to remove it?',
  '解锁主密码': 'Unlock master password',
  '请输入主密码以解密 AccessKey（AK/SK）。': 'Enter the master password to decrypt the AccessKeys (AK/SK).',
  '设置主密码': 'Set master password',
  '修改主密码': 'Change master password',
  '设置后 AccessKey ID / Secret 会加密保存到 data.json；每次启动 Obsidian 需要输入主密码解锁。忘记密码无法找回。':
    'AccessKey ID / Secret will be encrypted in data.json; Obsidian asks for the master password on every start. A forgotten password cannot be recovered.',
  '会直接修改笔记内容，建议先备份仓库。': 'This modifies note contents directly; back up your vault first.',
  '覆盖前会把原图另存到 _originals/ 备份。': 'The current originals will be backed up to _originals/ first.',
  '当前未开启「覆盖前备份原图」，覆盖后不可恢复。': 'Backup original before overwrite is off; overwrite cannot be undone.',
};

// 动态文案（带数字/文件名等）：按顺序匹配，命中即返回
const EN_PATTERNS = [
  [/^正在上传…$/, 'Uploading…'],
  [/^正在上传 1\/(\d+)…$/, 'Uploading 1/$1…'],
  [/^正在上传 \((\d+)\/(\d+)\)：(.*)　(\d+)%$/, 'Uploading ($1/$2): $3 $4%'],
  [/^正在上传 \((\d+)\/(\d+)\)：(.*)$/, 'Uploading ($1/$2): $3'],
  [/^上传失败：(.*)\n(.*)$/, 'Upload failed: $1\n$2'],
  [/^上传失败：(.*)$/, 'Upload failed: $1'],
  [/^正在上传本地附件…$/, 'Uploading local attachments…'],
  [/^上传本地附件 \((\d+)\/(\d+)\)：(.*)$/, 'Upload local attachment ($1/$2): $3'],
  [/^正在扫描本地附件…$/, 'Scanning local attachments…'],
  [/^上传本地附件…$/, 'Uploading local attachments…'],
  [/^处理 \((\d+)\/(\d+)\)：(.*)$/, 'Processing ($1/$2): $3'],
  [/^写回笔记失败：(.*)$/, 'Failed to write note: $1'],
  [/^本地附件上传完成：成功 (\d+) 处(?:，失败 (\d+) 处)?$/, (m) => 'Local attachments uploaded: ' + m[1] + ' succeeded' + (m[2] ? ', ' + m[2] + ' failed' : '')],
  [/^完成：(\d+) 篇笔记，(\d+) 处附件(?:，失败 (\d+) 处)?$/, (m) => 'Finished: ' + m[1] + ' notes, ' + m[2] + ' attachments' + (m[3] ? ', ' + m[3] + ' failed' : '')],
  [/^正在取消未完成的分片上传…$/, 'Cancelling unfinished multipart uploads…'],
  [/^取消 \((\d+)\/(\d+)\)：(.*)$/, 'Abort ($1/$2): $3'],
  [/^已清理分片断点：成功 (\d+) 个(?:，失败 (\d+) 个)?$/, (m) => 'Multipart checkpoints cleared: ' + m[1] + ' succeeded' + (m[2] ? ', ' + m[2] + ' failed' : '')],
  [/^正在扫描仓库…$/, 'Scanning vault…'],
  [/^替换中 \((\d+)\/(\d+)\)：(.*)$/, 'Rewriting ($1/$2): $3'],
  [/^完成：(\d+) 个文件，(\d+) 条链接(?:，失败 (\d+) 个)?$/, (m) => 'Finished: ' + m[1] + ' files, ' + m[2] + ' links' + (m[3] ? ', ' + m[3] + ' failed' : '')],
  [/^已重新签发 (\d+) 条链接$/, 'Re-signed $1 links'],
  [/^已替换 (\d+) 条旧链接$/, 'Rewrote $1 legacy links'],
  [/^已在 (\d+) 个文件里替换约 (\d+) 条链接。$/, 'Rewrite about $2 links in $1 files.'],
  [/^旧前缀：(.*)$/, 'Old prefix: $1'],
  [/^新地址：(.*)$/, 'New base: $1'],
  [/^这会直接修改笔记内容，建议先备份仓库。$/, 'This modifies note contents directly; back up your vault first.'],
  [/^将在 (\d+) 个文件里重新签发 (\d+) 条链接（已过期或 24 小时内过期）。$/, 'Re-sign $2 links in $1 files (expired or expiring within 24 hours).'],
  [/^只替换签名地址，不改图片\/音视频内容。$/, 'Only signed URLs are replaced; image/audio/video content is untouched.'],
  [/^建议先备份仓库。$/, 'Back up your vault first.'],
  [/^正在扫描仓库里的链接…$/, 'Scanning links in vault…'],
  [/^正在刷新…$/, 'Refreshing…'],
  [/^刷新中 \((\d+)\/(\d+)\)：(.*)$/, 'Refreshing ($1/$2): $3'],
  [/^完成：(\d+) 个文件，(\d+) 条链接(?:，失败 (\d+) 个)?$/, (m) => 'Finished: ' + m[1] + ' files, ' + m[2] + ' links' + (m[3] ? ', ' + m[3] + ' failed' : '')],
  [/^将上传 (\d+) 处本地附件到 OSS 并替换链接。$/, 'Upload $1 local attachments to OSS and replace the links.'],
  [/^原文件保留在本地，不会删除。$/, 'Local files are kept and never deleted.'],
  [/^将在 (\d+) 篇笔记里上传 (\d+) 处本地附件到 OSS 并替换链接。$/, 'Upload $2 local attachments in $1 notes to OSS and replace the links.'],
  [/^同一个本地文件只会上传一次；原文件保留在本地。$/, 'Each local file is uploaded once; local files are kept.'],
  [/^将旋转这篇笔记里的 (\d+) 张 OSS 图片，并覆盖云端对象。(.*)$/, (m) => 'Rotate ' + m[1] + ' OSS images in this note and overwrite the cloud objects.' + (m[2] ? ' ' + tt(m[2]) : '')],
  [/^桶里共 (\d+) 个对象，其中 (\d+) 个没有被任何 Markdown 笔记引用，合计 (.*) KB。$/, (m) => 'Bucket has ' + m[1] + ' objects; ' + m[2] + ' are not referenced by any Markdown note (' + m[3] + ' KB total).'],
  [/^删除选中的 (\d+) 个对象$/, 'Delete $1 selected objects'],
  [/^删除选中的 (\d+) 个对象$/, 'Delete $1 selected objects'],
  [/^正在扫描笔记与对象存储…$/, 'Scanning notes and object storage…'],
  [/^扫描失败：(.*)$/, 'Scan failed: $1'],
  [/^没有发现未被引用的对象（共 (\d+) 个对象）$/, 'No unreferenced objects found (' + '$1' + ' objects total)'],
  [/^正在删除…$/, 'Deleting…'],
  [/^删除 \((\d+)\/(\d+)\)：(.*)$/, 'Delete ($1/$2): $3'],
  [/^删除完成：成功 (\d+) 个(?:，失败 (\d+) 个)?$/, (m) => 'Delete finished: ' + m[1] + ' succeeded' + (m[2] ? ', ' + m[2] + ' failed' : '')],
  [/^批量旋转中…$/, 'Batch rotating…'],
  [/^批量旋转 \((\d+)\/(\d+)\)：(.*)$/, 'Batch rotate ($1/$2): $3'],
  [/^批量旋转完成：成功 (\d+) 张(?:，失败 (\d+) 张)?$/, (m) => 'Batch rotate finished: ' + m[1] + ' succeeded' + (m[2] ? ', ' + m[2] + ' failed' : '')],
  [/^已开始下载：(.*)$/, 'Download started: $1'],
  [/^另存为失败：(.*)$/, 'Save as failed: $1'],
  [/^已保存到笔记库：(.*)$/, 'Saved to vault: $1'],
  [/^保存到笔记库失败：(.*)$/, 'Failed to save to vault: $1'],
  [/^保存失败：(.*)$/, 'Save failed: $1'],
  [/^删除失败：(.*)$/, 'Delete failed: $1'],
  [/^移除失败：(.*)$/, 'Remove failed: $1'],
  [/^删除云端对象不可恢复（除非桶开启了版本控制）。$/, 'Deleting cloud objects cannot be undone (unless bucket versioning is enabled).'],
  [/^注意：仓库里有 (\d+) 篇笔记引用了它，删除云端后其他笔记里的这个(.*)也会失效。$/, (m) => 'Note: ' + m[1] + ' notes reference this object; deleting it from the cloud will break them too.'],
  [/^对象：(.*)$/, 'Object: $1'],
  [/^将旋转这篇笔记里的 (\d+) 张 OSS 图片，并覆盖云端对象。覆盖前会把原图另存到 _originals\/ 备份。$/, 'Rotate $1 OSS images in this note and overwrite the cloud objects. The current originals will be backed up to _originals/ first.'],
  [/^将旋转这篇笔记里的 (\d+) 张 OSS 图片，并覆盖云端对象。当前未开启「覆盖前备份原图」，覆盖后不可恢复。$/, 'Rotate $1 OSS images in this note and overwrite the cloud objects. Backup original before overwrite is off; overwrite cannot be undone.'],
  [/^已复制链接$/, 'Link copied'],
  [/^这张图没有设置尺寸$/, 'This image has no size set'],
  [/^没找到对应的媒体$/, 'Matching media not found'],
  [/^音频 \/ 视频：上传到 OSS（(.*)）$/, (m) => 'Audio / video: upload to OSS (' + (m[1] === '未配置桶' ? 'no bucket configured' : m[1]) + ')'],
  [/^音频 \/ 视频：上传到 S3（(.*)）$/, (m) => 'Audio / video: upload to S3 (' + (m[1] === '未配置桶' ? 'no bucket configured' : m[1]) + ')'],
  [/^音频 \/ 视频：上传到 PicList$/, 'Audio / video: upload to PicList'],
  [/^上传本地附件\)$/, 'Upload local attachments)'],
  [/^移除加密$/, 'Remove encryption'],
  [/^删除选中的 (\d+) 个对象$/, 'Delete $1 selected objects'],
  [/^未选中任何对象$/, 'Nothing selected'],
  [/^全选$/, 'Select all'],
  [/^全不选$/, 'Select none'],
  [/^正在扫描仓库…$/, 'Scanning vault…'],
  [/^正在扫描本地附件…$/, 'Scanning local attachments…'],
  [/^上传本地附件…$/, 'Uploading local attachments…'],
  [/^刷新中 \((\d+)\/(\d+)\)：(.*)$/, 'Refreshing ($1/$2): $3'],
  [/^替换中 \((\d+)\/(\d+)\)：(.*)$/, 'Rewriting ($1/$2): $3'],
  [/^删除 \((\d+)\/(\d+)\)：(.*)$/, 'Delete ($1/$2): $3'],
  [/^批量旋转 \((\d+)\/(\d+)\)：(.*)$/, 'Batch rotate ($1/$2): $3'],
  [/^取消 \((\d+)\/(\d+)\)：(.*)$/, 'Abort ($1/$2): $3'],
  [/^上传本地附件 \((\d+)\/(\d+)\)：(.*)$/, 'Upload local attachment ($1/$2): $3'],
  [/^处理 \((\d+)\/(\d+)\)：(.*)$/, 'Processing ($1/$2): $3'],
];

// 兜底：把残留的固定短语替换成英文（用于拼接出来的长句）
const EN_FRAGMENTS = [
  ['✅ 连接正常', '✅ Connection OK'],
  ['连接正常', 'Connection OK'],
  ['❌ 失败：', '❌ Failed: '],
  ['失败：', 'Failed: '],
  ['正在上传', 'Uploading'],
  ['正在扫描', 'Scanning'],
  ['正在刷新', 'Refreshing'],
  ['正在删除', 'Deleting'],
  ['正在替换', 'Rewriting'],
  ['上传失败：', 'Upload failed: '],
  ['保存失败：', 'Save failed: '],
  ['删除失败：', 'Delete failed: '],
  ['扫描失败：', 'Scan failed: '],
  ['写回笔记失败：', 'Failed to write note: '],
  ['另存为失败：', 'Save as failed: '],
  ['保存到笔记库失败：', 'Failed to save to vault: '],
  ['复制失败', 'Copy failed'],
  ['复制图片失败', 'Failed to copy image'],
  ['加载失败：', 'Load failed: '],
  ['未选中任何对象', 'Nothing selected'],
  ['未选中', 'Nothing selected'],
  ['全选', 'Select all'],
  ['全不选', 'Select none'],
  ['删除选中的 ', 'Delete selected '],
  [' 个对象', ' objects'],
  ['个对象', ' objects'],
  ['个文件', ' files'],
  ['条链接', ' links'],
  ['篇笔记', ' notes'],
  ['处附件', ' attachments'],
  ['张', ' images'],
  ['成功 ', 'succeeded '],
  ['，失败 ', ', '],
  [' 个', ' failed'],
  [' 张', ' failed'],
  [' 处', ' failed'],
  ['；', '; '],
  ['，', ', '],
  ['：', ': '],
  ['（', ' ('],
  ['）', ')'],
];

const EN_FRAGMENTS_SORTED = EN_FRAGMENTS.slice().sort((a, b) => b[0].length - a[0].length);

/** 界面文案翻译：中文模式原样返回；英文模式按精确表 → 模板 → 片段翻译 */
function tt(text) {
  const src = String(text === undefined || text === null ? '' : text);
  if (UI_LANG !== 'en') return src;
  if (!src) return src;

  if (Object.prototype.hasOwnProperty.call(EN_TEXT, src)) return EN_TEXT[src];

  for (let i = 0; i < EN_PATTERNS.length; i++) {
    const re = EN_PATTERNS[i][0];
    if (re.test(src)) {
      const rep = EN_PATTERNS[i][1];
      if (typeof rep === 'function') return rep(src.match(re));
      return src.replace(re, rep);
    }
  }

  // 没有整句命中：按最长短语逐段替换，避免遗留中文
  let out = src;
  let changed = false;
  for (let i = 0; i < EN_FRAGMENTS_SORTED.length; i++) {
    const from = EN_FRAGMENTS_SORTED[i][0];
    if (out.indexOf(from) !== -1) {
      out = out.split(from).join(EN_FRAGMENTS_SORTED[i][1]);
      changed = true;
    }
  }
  if (changed) return out;
  return EN_TEXT[src] || src;
}

/* ---------- 自动翻译组件包装 ---------- */

function wrapButtonComponent(btn) {
  if (!btn || btn.__i18nWrapped) return btn;
  btn.__i18nWrapped = true;
  if (typeof btn.setButtonText === 'function') {
    const orig = btn.setButtonText.bind(btn);
    btn.setButtonText = function (text) {
      orig(tt(text));
      return btn;
    };
  }
  if (typeof btn.setTooltip === 'function') {
    const origTip = btn.setTooltip.bind(btn);
    btn.setTooltip = function (text) {
      origTip(tt(text));
      return btn;
    };
  }
  return btn;
}

function wrapTextComponent(text) {
  if (!text || text.__i18nWrapped) return text;
  text.__i18nWrapped = true;
  if (typeof text.setPlaceholder === 'function') {
    const orig = text.setPlaceholder.bind(text);
    text.setPlaceholder = function (value) {
      orig(tt(value));
      return text;
    };
  }
  return text;
}

function wrapDropdownComponent(dd) {
  if (!dd || dd.__i18nWrapped) return dd;
  dd.__i18nWrapped = true;
  if (typeof dd.addOption === 'function') {
    const orig = dd.addOption.bind(dd);
    dd.addOption = function (value, display) {
      orig(value, typeof display === 'string' ? tt(display) : display);
      return dd;
    };
  }
  return dd;
}

function wrapMenuItem(item) {
  if (!item || item.__i18nWrapped) return item;
  item.__i18nWrapped = true;
  if (typeof item.setTitle === 'function') {
    const orig = item.setTitle.bind(item);
    item.setTitle = function (title) {
      orig(tt(title));
      return item;
    };
  }
  return item;
}

class Setting extends BaseSetting {
  setName(name) {
    return super.setName(tt(name));
  }
  setDesc(desc) {
    return super.setDesc(tt(desc));
  }
  addButton(cb) {
    return super.addButton((btn) => {
      wrapButtonComponent(btn);
      return cb(btn);
    });
  }
  addText(cb) {
    return super.addText((text) => {
      wrapTextComponent(text);
      return cb(text);
    });
  }
  addDropdown(cb) {
    return super.addDropdown((dd) => {
      wrapDropdownComponent(dd);
      return cb(dd);
    });
  }
}

class Notice extends BaseNotice {
  constructor(message, timeout) {
    super(tt(message), timeout);
    if (typeof this.setMessage === 'function' && !this.__i18nWrapped) {
      this.__i18nWrapped = true;
      const orig = this.setMessage.bind(this);
      this.setMessage = (msg) => orig(tt(msg));
    }
  }
}

class Menu extends BaseMenu {
  addItem(cb) {
    const r = super.addItem((item) => {
      wrapMenuItem(item);
      return cb(item);
    });
    return r === undefined ? this : r;
  }
}

/* =============================================================================
 * 一、配置区
 *   默认值写在这里；实际运行时读的是 data.json（设置面板里可改）。
 * ========================================================================== */

const DEFAULT_SETTINGS = {
  // 界面语言：'auto'（跟随 Obsidian）/ 'zh' / 'en'
  language: 'auto',
  // 上传方式：'piclist'（本地服务）/ 's3'（S3 兼容存储）/ 'oss'（阿里云 OSS 原生）
  provider: 'piclist',
  // PicList 本地服务地址（默认端口 36677）
  uploadUrl: 'http://127.0.0.1:36677/upload',
  // 图片处理策略，见下方注释
  imageMode: 'auto',
  // 阿里云 OSS 原生配置（provider === 'oss'）
  oss: {
    endpoint: '', // 自定义域名或默认访问域名，例：https://cdn.example.com
    bucket: '', // 桶名，签名时要用（即使走自定义域名也要填）
    accessKeyId: '',
    secretAccessKey: '',
    accessMode: 'presigned', // 'presigned'（私有 + URL 签名）或 'public'（公共读）
    signatureVersion: 'v4', // 'v4'（OSS4-HMAC-SHA256，推荐）或 'v1'（旧版兼容）
    region: 'cn-hongkong', // V4 签名地域（如 cn-hangzhou / cn-hongkong）；标准 endpoint 会自动识别
    signHours: 24, // URL 签名有效期（小时）。短一点更安全，靠「渲染时签名」兜住体验
    multipartThresholdMB: 8, // 超过该大小（MB）用分片上传；0 = 关闭分片
    partSizeMB: 8, // 分片大小（MB），范围 1-512
    renderSign: true, // 渲染时重新签名：显示瞬间现签，笔记里存旧签名也不影响
    autoRefresh: true, // 自动续期：定时把已打开笔记里快过期的链接重签并写回
    publicBaseUrl: '', // 公共读时的前缀，留空则用 endpoint
    pathPrefix: 'obsidian',
    legacyBaseUrl: '', // 旧图床前缀（如雨云），用于「替换旧链接」命令
    backupOriginal: true, // 覆盖（旋转/裁剪/批量旋转）前，把原图另存到 _originals/
    compressImages: false, // 上传前压缩图片
    imageQuality: 82, // 压缩质量（1-100）
    maxImageWidth: 0, // 压缩时最大宽度（px），0 = 不限制
    convertWebp: false, // 压缩时转成 WebP（扩展名也会改）
    stripExif: false, // 上传前重新编码去掉 EXIF（含 GPS）
  },
  // S3 兼容存储配置（provider === 's3' 时使用）
  s3: {
    endpoint: '', // 例：https://<accountid>.r2.cloudflarestorage.com 或 http://127.0.0.1:9000
    region: 'auto', // Cloudflare R2 填 auto；AWS 填具体区域，如 us-east-1
    bucket: '',
    accessKeyId: '',
    secretAccessKey: '',
    accessMode: 'public', // 'public'（桶公开读）或 'presigned'（私有桶，用密钥生成预签名链接）
    presignDays: 7, // 预签名有效期（天），SigV4 上限 7
    publicBaseUrl: '', // 公开访问前缀，例：https://cdn.example.com（公开读时建议填写）
    pathPrefix: 'obsidian', // 对象名前缀（相当于目录），留空则直接放在桶根目录
    pathStyle: true, // MinIO / R2 用 true；AWS S3 可改 false（虚拟主机风格）
  },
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
  // 统一生成「时间戳 + 原文件名(ASCII) + 随机串」的对象名：
  //  1) 连续粘贴同名截图（都叫 image.png）不会互相覆盖；
  //  2) 全 ASCII，规避 OSS 签名对非 ASCII 路径的编码差异。
  const original = ((file && file.name) || '').trim();
  let ext = getExtension(original);
  if (!ext) {
    ext = (MIME_EXT[((file && file.type) || '').toLowerCase()] || '').replace(/^\./, '');
  }

  let base = original.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 24);
  if (!base) base = 'media';

  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) +
    '-' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
  const rand = Math.random().toString(36).slice(2, 6);

  return stamp + '-' + base + '-' + rand + (ext ? '.' + ext : '');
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
function buildMarkup(kind, url, alt) {
  if (kind === 'image') {
    // URL 里如果有空格或括号，用 <> 包起来，Markdown 才能正确识别
    const safe = /[\s()<>]/.test(url) ? '<' + url.replace(/>/g, '%3E') + '>' : url;
    return '![' + (alt || '') + '](' + safe + ')';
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
/* ---------- 主密码加密（AES-GCM + PBKDF2-SHA256） ---------- */

const PBKDF2_ITERATIONS = 210000;

function base64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveMasterKey(password, saltBytes, iterations) {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(password || '')),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: Number(iterations) || PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptSecrets(secrets, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(secrets));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, data));
  return { iv: bytesToBase64(iv), ciphertext: bytesToBase64(ct) };
}

async function decryptSecrets(envelope, key) {
  const iv = base64ToBytes(envelope.iv);
  const ct = base64ToBytes(envelope.ciphertext);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv }, key, ct);
  return JSON.parse(new TextDecoder().decode(plain));
}

function collectSecretPayload(settings) {
  return {
    oss: {
      accessKeyId: (settings.oss && settings.oss.accessKeyId) || '',
      secretAccessKey: (settings.oss && settings.oss.secretAccessKey) || '',
    },
    s3: {
      accessKeyId: (settings.s3 && settings.s3.accessKeyId) || '',
      secretAccessKey: (settings.s3 && settings.s3.secretAccessKey) || '',
    },
  };
}

function applySecretPayload(settings, payload) {
  if (!payload) return;
  if (payload.oss && settings.oss) {
    settings.oss.accessKeyId = payload.oss.accessKeyId || '';
    settings.oss.secretAccessKey = payload.oss.secretAccessKey || '';
  }
  if (payload.s3 && settings.s3) {
    settings.s3.accessKeyId = payload.s3.accessKeyId || '';
    settings.s3.secretAccessKey = payload.s3.secretAccessKey || '';
  }
}

function getLocalPathOfFile(file) {
  try {
    if (file && typeof file.path === 'string' && file.path) return file.path;
    // 手机端没有 require / electron，直接跳过
    if (typeof require !== 'function') return '';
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
 * 三·B、内置 S3 兼容存储上传（AWS S3 / Cloudflare R2 / MinIO / Backblaze B2）
 *   上传：AWS Signature V4 + 单次 PUT Object
 *   访问：
 *     - 公开读  → 直接返回 publicBaseUrl/key（桶需开启公共读，或前面挂 CDN）
 *     - 私有读  → 返回预签名 GET 链接（带 X-Amz-Signature），用密钥签名，最长 7 天
 *   签名用 WebCrypto（crypto.subtle），桌面端和移动端都能用，不依赖 Node。
 * ========================================================================== */

// SigV4 预签名链接的有效期上限就是 7 天（604800 秒）
const S3_MAX_PRESIGN_SECONDS = 604800;

function toHex(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

async function sha256Hex(input) {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  return toHex(await crypto.subtle.digest('SHA-256', data));
}

async function hmacSha256(keyBytes, message) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const msg = typeof message === 'string' ? new TextEncoder().encode(message) : message;
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
}

/** RFC 3986 编码：encodeURIComponent 不处理 ! ' ( ) * ，AWS 要求这几个也编码 */
function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/** 对象名的路径编码：保留 / 作为分隔符 */
function encodeS3Path(key) {
  return String(key)
    .split('/')
    .map((seg) => encodeRfc3986(seg))
    .join('/');
}

/** 生成 20261214T012345Z 这种格式 */
function amzDateString(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function normalizeEndpoint(endpoint) {
  let value = (endpoint || '').trim().replace(/\/+$/, '');
  if (!value) throw new Error('未填写 Endpoint');
  if (!/^https?:\/\//i.test(value)) value = 'https://' + value;
  return value;
}

/** 对象 key = 前缀 + 文件名 */
function s3ObjectKey(cfg, fileName) {
  const prefix = (cfg.pathPrefix || '').trim().replace(/^\/+|\/+$/g, '');
  return prefix ? prefix + '/' + fileName : fileName;
}

/** 实际请求的 URL（path-style 或虚拟主机风格） */
function s3ObjectUrl(cfg, key) {
  const url = new URL(normalizeEndpoint(cfg.endpoint));
  const bucket = (cfg.bucket || '').trim();
  if (!bucket) throw new Error('未填写 Bucket');

  const encodedKey = encodeS3Path(key);
  if (cfg.pathStyle) {
    url.pathname = url.pathname.replace(/\/+$/, '') + '/' + bucket + '/' + encodedKey;
  } else {
    url.hostname = bucket + '.' + url.hostname;
    url.pathname = url.pathname.replace(/\/+$/, '') + '/' + encodedKey;
  }
  return url;
}

function extractS3Error(text) {
  if (!text) return '';
  const match = /<Message>([\s\S]*?)<\/Message>/i.exec(text) || /<Code>([\s\S]*?)<\/Code>/i.exec(text);
  return match ? '：' + match[1].trim() : '';
}

async function s3SigningKey(cfg, dateStamp, region) {
  const secret = (cfg.secretAccessKey || '').trim();
  const kDate = await hmacSha256(new TextEncoder().encode('AWS4' + secret), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, 's3');
  return hmacSha256(kService, 'aws4_request');
}

/** 上传一个对象（body 为 ArrayBuffer） */
async function s3Put(cfg, body, key, contentType) {
  const url = s3ObjectUrl(cfg, key);
  const accessKeyId = (cfg.accessKeyId || '').trim();
  const secret = (cfg.secretAccessKey || '').trim();
  const region = (cfg.region || 'auto').trim();
  if (!accessKeyId || !secret) throw new Error('未填写 Access Key ID / Secret Access Key');

  const payloadHash = await sha256Hex(body);
  const amzDate = amzDateString(new Date());
  const dateStamp = amzDate.slice(0, 8);
  const scope = dateStamp + '/' + region + '/s3/aws4_request';

  // 只签 host / x-amz-content-sha256 / x-amz-date 三个头：
  // Content-Type 交给服务端记录，但不参与签名，避免 requestUrl 自动补头导致签名不匹配
  const canonicalHeaders =
    'host:' + url.host + '\n' +
    'x-amz-content-sha256:' + payloadHash + '\n' +
    'x-amz-date:' + amzDate + '\n';
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = ['PUT', url.pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');

  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');
  const signature = toHex(await hmacSha256(await s3SigningKey(cfg, dateStamp, region), stringToSign));

  const res = await requestUrl({
    url: url.toString(),
    method: 'PUT',
    headers: {
      'Content-Type': contentType || 'application/octet-stream',
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization:
        'AWS4-HMAC-SHA256 Credential=' + accessKeyId + '/' + scope +
        ', SignedHeaders=' + signedHeaders + ', Signature=' + signature,
    },
    body: body,
    throw: false,
  });

  if (res.status < 200 || res.status >= 300) {
    throw new Error('S3 上传失败（HTTP ' + res.status + '）' + extractS3Error(res.text));
  }
}

/** 生成预签名 GET 链接（私有桶用密钥访问） */
async function s3PresignGet(cfg, key, expiresSeconds) {
  const url = s3ObjectUrl(cfg, key);
  const accessKeyId = (cfg.accessKeyId || '').trim();
  const secret = (cfg.secretAccessKey || '').trim();
  const region = (cfg.region || 'auto').trim();
  if (!accessKeyId || !secret) throw new Error('未填写 Access Key ID / Secret Access Key');

  const expires = Math.min(Math.max(60, Math.floor(expiresSeconds)), S3_MAX_PRESIGN_SECONDS);
  const amzDate = amzDateString(new Date());
  const dateStamp = amzDate.slice(0, 8);
  const scope = dateStamp + '/' + region + '/s3/aws4_request';

  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': accessKeyId + '/' + scope,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalQuery = Object.keys(params)
    .sort()
    .map((k) => encodeRfc3986(k) + '=' + encodeRfc3986(params[k]))
    .join('&');

  const canonicalRequest = ['GET', url.pathname, canonicalQuery, 'host:' + url.host + '\n', 'host', 'UNSIGNED-PAYLOAD'].join('\n');

  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');
  const signature = toHex(await hmacSha256(await s3SigningKey(cfg, dateStamp, region), stringToSign));

  return url.origin + url.pathname + '?' + canonicalQuery + '&X-Amz-Signature=' + signature;
}

/** 预签名有效期（秒），默认 7 天 */
function presignSeconds(cfg) {
  const days = Number(cfg.presignDays) || 7;
  return Math.min(Math.max(1, days), 7) * 86400;
}

/** 公开读模式的最终链接 */
function buildPublicUrl(cfg, key) {
  const base = (cfg.publicBaseUrl || '').trim().replace(/\/+$/, '');
  if (base) return base + '/' + encodeS3Path(key);
  // 没填公开前缀时退化为桶的直链（要求桶允许公共读）
  return s3ObjectUrl(cfg, key).toString();
}

/** 从已有的链接里反推对象 key，用于重新签发预签名链接 */
function extractKeyFromUrl(cfg, urlString) {
  const url = new URL(urlString);
  let path = url.pathname.replace(/^\/+/, '');

  const base = (cfg.publicBaseUrl || '').trim().replace(/\/+$/, '');
  if (base) {
    const baseUrl = new URL(base);
    if (baseUrl.host === url.host) {
      const basePath = baseUrl.pathname.replace(/^\/+|\/+$/g, '');
      if (basePath && path.indexOf(basePath + '/') === 0) {
        path = path.slice(basePath.length + 1);
      }
    }
  } else if (cfg.pathStyle) {
    const bucket = (cfg.bucket || '').trim();
    if (bucket && path.indexOf(bucket + '/') === 0) path = path.slice(bucket.length + 1);
  }

  return decodeURIComponent(path);
}

/** 上传一个 File 到 S3，返回可直接写进笔记的链接 */
async function uploadToS3(cfg, file, fileName) {
  const key = s3ObjectKey(cfg, fileName);
  await s3Put(cfg, await file.arrayBuffer(), key, file.type);

  if ((cfg.accessMode || 'public') === 'presigned') {
    return s3PresignGet(cfg, key, presignSeconds(cfg));
  }
  return buildPublicUrl(cfg, key);
}

/* =============================================================================
 * 三·C、阿里云 OSS 原生上传（V1 签名）
 *   - 上传：PUT + Authorization: OSS AK:base64(HMAC-SHA1(...))
 *   - 读取：URL 签名（不含 Host，默认域名和自定义域名通用），有效期可设几年
 *   - 进度：优先用 XMLHttpRequest 拿 upload.onprogress，失败自动回退 requestUrl
 * ========================================================================== */

function bytesToBase64(bytes) {
  let str = '';
  for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
  return btoa(str);
}

async function hmacSha1Base64(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return bytesToBase64(new Uint8Array(sig));
}

function ossBaseUrl(cfg) {
  let endpoint = (cfg.endpoint || '').trim().replace(/\/+$/, '');
  if (!endpoint) throw new Error('未填写 OSS 访问地址');
  if (!/^https?:\/\//i.test(endpoint)) endpoint = 'https://' + endpoint;
  return endpoint;
}

function ossObjectKey(cfg, fileName) {
  const prefix = (cfg.pathPrefix || '').trim().replace(/^\/+|\/+$/g, '');
  return prefix ? prefix + '/' + fileName : fileName;
}

function ossUrl(cfg, key) {
  return ossBaseUrl(cfg) + '/' + encodeS3Path(key);
}

/**
 * V1 签名：Signature = base64(HMAC-SHA1(SK, VERB + "\n" + MD5 + "\n" + ContentType + "\n" + Date/Expires + "\n" + "/bucket/key"))
 * 注意：签名里不含 Host，所以同一个签名在默认域名和自定义域名下都有效。
 */
async function ossSign(cfg, verb, contentType, dateOrExpires, key, subresources) {
  const bucket = (cfg.bucket || '').trim();
  if (!bucket) throw new Error('未填写 Bucket');
  const ak = (cfg.accessKeyId || '').trim();
  const sk = (cfg.secretAccessKey || '').trim();
  if (!ak || !sk) throw new Error('未填写 AccessKey ID / Secret');

  let resource = '/' + bucket + '/' + key;
  if (subresources) resource += '?' + subresources;
  const stringToSign = verb + '\n\n' + (contentType || '') + '\n' + dateOrExpires + '\n' + resource;
  return { ak, signature: await hmacSha1Base64(sk, stringToSign) };
}

/* ---------- 阿里云 OSS V4 签名（OSS4-HMAC-SHA256） ---------- */

const OSS_V4_MAX_EXPIRES = 604800; // V4 预签名最长 7 天

function ossSignVersion(cfg) {
  return (cfg.signatureVersion || 'v4') === 'v1' ? 'v1' : 'v4';
}

/** 取 V4 签名用的地域：标准 endpoint 自动识别，自定义域名用设置里的 Region */
function ossRegion(cfg) {
  try {
    const host = new URL(ossBaseUrl(cfg)).hostname;
    const m = /(?:^|\.)oss-([a-z0-9-]+)\.aliyuncs\.com$/i.exec(host);
    if (m) return m[1];
  } catch (e) {}
  const region = (cfg.region || '').trim();
  if (!region) throw new Error('未填写 OSS 地域（Region），V4 签名必填，例如 cn-hongkong');
  return region;
}

/** 把 query 对象编码成排序后的规范查询串（空值只保留 key） */
function canonicalQueryString(query) {
  if (!query) return '';
  const pairs = [];
  const keys = Object.keys(query);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = query[k];
    if (v === undefined) continue;
    const ek = encodeRfc3986(k);
    const ev = v === '' || v === null ? '' : encodeRfc3986(String(v));
    pairs.push([ek, ev]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return pairs.map((p) => (p[1] === '' ? p[0] : p[0] + '=' + p[1])).join('&');
}

/** 规范请求 + 待签串 + 签名（纯计算，暴露给测试用） */
async function ossV4Build(ak, sk, region, method, bucket, key, query, headers, datetime) {
  const date = datetime.slice(0, 8);
  const scope = date + '/' + region + '/oss/aliyun_v4_request';
  const canonicalUri = '/' + bucket + '/' + encodeS3Path(key || '');
  const canonicalQuery = canonicalQueryString(query);

  const lower = {};
  const hk = Object.keys(headers || {});
  for (let i = 0; i < hk.length; i++) {
    const k = hk[i].toLowerCase();
    const v = String(headers[hk[i]]).trim();
    if (v !== '') lower[k] = v;
  }
  const signedKeys = Object.keys(lower)
    .filter((k) => k === 'content-type' || k === 'content-md5' || k.indexOf('x-oss-') === 0)
    .sort();
  const canonicalHeaders = signedKeys.map((k) => k + ':' + lower[k] + '\n').join('');
  const canonicalRequest = [String(method).toUpperCase(), canonicalUri, canonicalQuery, canonicalHeaders, '', 'UNSIGNED-PAYLOAD'].join('\n');
  const hashed = await sha256Hex(canonicalRequest);
  const stringToSign = ['OSS4-HMAC-SHA256', datetime, scope, hashed].join('\n');

  let kBytes = new TextEncoder().encode('aliyun_v4' + sk);
  kBytes = await hmacSha256(kBytes, date);
  kBytes = await hmacSha256(kBytes, region);
  kBytes = await hmacSha256(kBytes, 'oss');
  kBytes = await hmacSha256(kBytes, 'aliyun_v4_request');
  const signature = toHex(await hmacSha256(kBytes, stringToSign));
  return { signature: signature, scope: scope, date: date, canonicalRequest: canonicalRequest, stringToSign: stringToSign };
}

/** 生成 V4 预签名 URL（GET / PUT / 分片 PUT，支持附加 query） */
async function ossV4SignedUrl(cfg, method, key, opts) {
  opts = opts || {};
  const bucket = (cfg.bucket || '').trim();
  if (!bucket) throw new Error('未填写 Bucket');
  const ak = (cfg.accessKeyId || '').trim();
  const sk = (cfg.secretAccessKey || '').trim();
  if (!ak || !sk) throw new Error('未填写 AccessKey ID / Secret');
  const region = ossRegion(cfg);
  const datetime = opts.datetime || amzDateString(new Date());
  const date = datetime.slice(0, 8);
  const scope = date + '/' + region + '/oss/aliyun_v4_request';
  const expires = Math.max(1, Math.min(OSS_V4_MAX_EXPIRES, Math.floor(Number(opts.expiresSeconds) || 3600)));

  const query = Object.assign({}, opts.query || {}, {
    'x-oss-credential': ak + '/' + scope,
    'x-oss-date': datetime,
    'x-oss-expires': String(expires),
    'x-oss-signature-version': 'OSS4-HMAC-SHA256',
  });
  const headers = {};
  if (opts.contentType) headers['content-type'] = opts.contentType;

  const built = await ossV4Build(ak, sk, region, method, bucket, key, query, headers, datetime);
  query['x-oss-signature'] = built.signature;
  return ossUrl(cfg, key) + '?' + canonicalQueryString(query);
}

/** V4 请求头鉴权（用于 List / Delete / 分片初始化等管理请求） */
async function ossV4AuthHeaders(cfg, method, key, query, opts) {
  opts = opts || {};
  const bucket = (cfg.bucket || '').trim();
  if (!bucket) throw new Error('未填写 Bucket');
  const ak = (cfg.accessKeyId || '').trim();
  const sk = (cfg.secretAccessKey || '').trim();
  if (!ak || !sk) throw new Error('未填写 AccessKey ID / Secret');
  const region = ossRegion(cfg);
  const datetime = opts.datetime || amzDateString(new Date());

  const signHeaders = Object.assign({}, opts.signHeaders || {});
  signHeaders['x-oss-date'] = datetime;
  signHeaders['x-oss-content-sha256'] = 'UNSIGNED-PAYLOAD';
  if (opts.contentType) signHeaders['content-type'] = opts.contentType;

  const built = await ossV4Build(ak, sk, region, method, bucket, key, query || {}, signHeaders, datetime);
  const send = {
    'x-oss-date': datetime,
    'x-oss-content-sha256': 'UNSIGNED-PAYLOAD',
    Authorization: 'OSS4-HMAC-SHA256 Credential=' + ak + '/' + built.scope + ',Signature=' + built.signature,
  };
  if (opts.contentType) send['Content-Type'] = opts.contentType;
  return send;
}

function extractOssError(text) {
  if (!text) return '';
  const m = /<Message>([\s\S]*?)<\/Message>/i.exec(text) || /<Code>([\s\S]*?)<\/Code>/i.exec(text);
  return m ? '：' + m[1].trim() : '';
}

let ACTIVE_XHR = null; // 当前正在跑的 XHR，取消上传时用于 abort()

function parseXhrHeaders(raw) {
  const out = {};
  if (!raw) return out;
  const lines = String(raw).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const idx = lines[i].indexOf(':');
    if (idx > 0) {
      out[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim();
    }
  }
  return out;
}

/** XHR 上传：能拿到真实进度；失败时抛出 __fallback，交给 requestUrl 重试 */
function xhrSend(method, url, headers, body, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    ACTIVE_XHR = xhr;
    xhr.open(method, url, true);
    Object.keys(headers).forEach((name) => xhr.setRequestHeader(name, headers[name]));

    if (onProgress && xhr.upload) {
      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) onProgress(evt.loaded / evt.total);
      };
    }

    xhr.onload = () => {
      if (ACTIVE_XHR === xhr) ACTIVE_XHR = null;
      resolve({ status: xhr.status, text: xhr.responseText || '', headers: parseXhrHeaders(xhr.getAllResponseHeaders()) });
    };
    const fail = (message, cancelled) => {
      if (ACTIVE_XHR === xhr) ACTIVE_XHR = null;
      const err = new Error(message);
      if (cancelled) err.__cancelled = true;
      else err.__fallback = true;
      reject(err);
    };
    xhr.onerror = () => fail('XHR 网络错误（可能是 CORS 未配置）');
    xhr.ontimeout = () => fail('XHR 超时');
    xhr.onabort = () => fail('已取消上传', true);

    xhr.send(body);
  });
}

/** 把附加 query 对象拼成 V1 签名要用的子资源串（按 key 排序，值不编码） */
function buildV1Subresources(query) {
  if (!query) return '';
  return Object.keys(query)
    .filter((k) => query[k] !== undefined)
    .sort()
    .map((k) => (query[k] === '' || query[k] === null ? k : k + '=' + query[k]))
    .join('&');
}

function appendQuery(url, query) {
  const qs = canonicalQueryString(query);
  return qs ? url + '?' + qs : url;
}

/**
 * 生成 PUT 的预签名 URL。
 * 为什么不用 Authorization + Date 头：Date 在浏览器的「禁止设置的请求头」名单里，
 * XHR 会静默丢掉它，OSS 就会报 `requires a valid Date`。改成 URL 签名后，
 * 请求只需要 Content-Type，XHR 才能正常上传并给出进度。
 * query 用于分片上传：{ partNumber: '1', uploadId: '...' }
 */
async function ossPresignPut(cfg, key, contentType, expiresSeconds, query) {
  const extra = query && Object.keys(query).length ? query : null;
  if (ossSignVersion(cfg) === 'v4') {
    const sec = Math.min(OSS_V4_MAX_EXPIRES, Math.max(60, expiresSeconds || 3600));
    return ossV4SignedUrl(cfg, 'PUT', key, { expiresSeconds: sec, contentType: contentType, query: extra });
  }

  const expires = Math.floor(Date.now() / 1000) + Math.max(60, expiresSeconds || 3600);
  const sub = buildV1Subresources(extra);
  const { ak, signature } = await ossSign(cfg, 'PUT', contentType, String(expires), key, sub || undefined);
  const base = ossUrl(cfg, key);
  const qs = extra ? canonicalQueryString(extra) + '&' : '';
  return (
    base +
    '?' + qs +
    'OSSAccessKeyId=' + encodeURIComponent(ak) +
    '&Expires=' + expires +
    '&Signature=' + encodeURIComponent(signature)
  );
}

async function ossPut(cfg, body, key, contentType, onProgress) {
  const type = contentType || 'application/octet-stream';
  const url = await ossPresignPut(cfg, key, type, 3600);
  const headers = { 'Content-Type': type };

  // 1) 优先 XHR（有进度条）
  if (typeof XMLHttpRequest !== 'undefined') {
    try {
      const res = await xhrSend('PUT', url, headers, body, onProgress);
      if (res.status >= 200 && res.status < 300) return;
      throw new Error('OSS 上传失败（HTTP ' + res.status + '）' + extractOssError(res.text));
    } catch (err) {
      if (err && err.__cancelled) throw err; // 用户取消：不再回退重试
      if (!err || !err.__fallback) throw err; // 签名/权限错误直接抛，不做无意义重试
      // 否则（CORS / 网络）落到下面用 requestUrl 再试一次
    }
  }

  // 2) 回退：requestUrl（无进度，但不受 CORS 限制）
  const res = await requestUrl({ url, method: 'PUT', headers, body, throw: false });
  if (res.status < 200 || res.status >= 300) {
    throw new Error('OSS 上传失败（HTTP ' + res.status + '）' + extractOssError(res.text));
  }
}

/** 生成 OSS URL 签名链接（有效期按小时，默认 24 小时；V4 自动封顶 7 天） */
async function ossPresign(cfg, key) {
  const hours = Number(cfg.signHours) || 24;
  const seconds = Math.max(3600, Math.floor(hours) * 3600);
  if (ossSignVersion(cfg) === 'v4') {
    return ossV4SignedUrl(cfg, 'GET', key, { expiresSeconds: Math.min(OSS_V4_MAX_EXPIRES, seconds) });
  }

  const expires = Math.floor(Date.now() / 1000) + Math.max(1, Math.floor(hours)) * 3600;
  const { ak, signature } = await ossSign(cfg, 'GET', '', String(expires), key);

  return (
    ossUrl(cfg, key) +
    '?OSSAccessKeyId=' + encodeURIComponent(ak) +
    '&Expires=' + expires +
    '&Signature=' + encodeURIComponent(signature)
  );
}

function ossPublicUrl(cfg, key) {
  const base = ((cfg.publicBaseUrl || '').trim() || ossBaseUrl(cfg)).replace(/\/+$/, '');
  return base + '/' + encodeS3Path(key);
}

/** 从 OSS 链接反推对象 key（路径去掉开头的 /） */
function extractOssKey(urlString) {
  const url = new URL(urlString);
  return decodeURIComponent(url.pathname.replace(/^\/+/, ''));
}

/** 把 OSS 的 20261219T020207Z 转成秒时间戳 */
function parseOssDateTime(value) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(String(value || ''));
  if (!m) return 0;
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) / 1000);
}

/** 从链接里读过期时间（V1 的 Expires 或 V4 的 x-oss-date + x-oss-expires），读不到返回 0 */
function parseExpires(urlString) {
  try {
    const params = new URL(urlString).searchParams;
    const v1 = params.get('Expires');
    if (v1) return Number(v1) || 0;
    const ossDate = params.get('x-oss-date');
    const ossExpires = params.get('x-oss-expires');
    if (ossDate && ossExpires) return parseOssDateTime(ossDate) + (Number(ossExpires) || 0);
    return 0;
  } catch (e) {
    return 0;
  }
}

/** 上传一个 File 到 OSS，返回可直接写进笔记的链接 */
async function uploadToOss(cfg, file, fileName, onProgress) {
  const key = ossObjectKey(cfg, fileName);
  await ossPut(cfg, await file.arrayBuffer(), key, file.type, onProgress);

  if ((cfg.accessMode || 'presigned') === 'public') return ossPublicUrl(cfg, key);
  return ossPresign(cfg, key);
}

/* ---------- OSS 分片上传（大文件 / 断点续传） ---------- */

const OSS_MULTIPART_MAX_PARTS = 10000;

function shouldUseOssMultipart(cfg, file) {
  const threshold = Number(cfg.multipartThresholdMB);
  if (!(threshold > 0)) return false;
  if (!file || !file.size) return false;
  return file.size >= threshold * 1024 * 1024;
}

/** 算分片大小：按设置（MB），并保证总片数不超过 10000 */
function ossMultipartPartSize(cfg, totalSize) {
  let mb = Math.floor(Number(cfg.partSizeMB) || 8);
  mb = Math.max(1, Math.min(512, mb));
  let size = mb * 1024 * 1024;
  while (Math.ceil(totalSize / size) > OSS_MULTIPART_MAX_PARTS && size < 5 * 1024 * 1024 * 1024) {
    size *= 2;
  }
  return size;
}

function xmlEscapeText(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function quoteEtag(etag) {
  const v = String(etag || '').trim();
  if (!v) throw new Error('缺少分片 ETag');
  if (v.charAt(0) === '"' && v.charAt(v.length - 1) === '"') return v;
  return '"' + v + '"';
}

function xmlEscapeContent(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildCompleteMultipartXml(totalParts, partsByNumber) {
  let xml = '<CompleteMultipartUpload>';
  for (let n = 1; n <= totalParts; n++) {
    xml += '<Part><PartNumber>' + n + '</PartNumber><ETag>' + xmlEscapeContent(quoteEtag(partsByNumber[String(n)])) + '</ETag></Part>';
  }
  xml += '</CompleteMultipartUpload>';
  return xml;
}

/** 列举某个 uploadId 已上传的分片（返回 { '1': etag, ... }），用于补拿 ETag */
async function ossListParts(cfg, key, uploadId) {
  const res = await ossRequest(cfg, 'GET', key, { uploadId: uploadId }, { subresources: ['uploadId'] });
  if (res.status < 200 || res.status >= 300) {
    throw new Error('列举分片失败（HTTP ' + res.status + '）' + extractOssError(res.text));
  }
  const out = {};
  const blocks = (res.text || '').match(/<Part>[\s\S]*?<\/Part>/g) || [];
  for (const block of blocks) {
    const num = (/<PartNumber>(\d+)<\/PartNumber>/.exec(block) || [])[1];
    const etag = (/<ETag>([\s\S]*?)<\/ETag>/.exec(block) || [])[1];
    if (num && etag) out[num] = decodeXmlEntities(etag).trim();
  }
  return out;
}

/* ---------- OSS 其他操作：列举 / 删除 / 旋转 ---------- */

function decodeXmlEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 通用 OSS 管理请求（用于 ListObjects / DeleteObject / 分片初始化·合并·取消）。
 * key 为空表示桶级操作。query 是对象（字符串值）；opts.subresources 是 V1 签名要拼进
 * 规范资源里的子资源 key 列表（如 ['uploads'] / ['uploadId']）。
 */
async function ossRequest(cfg, method, key, query, opts) {
  opts = opts || {};
  const base = ossBaseUrl(cfg);
  const bucket = (cfg.bucket || '').trim();
  if (!bucket) throw new Error('未填写 Bucket');

  const q = query || {};
  const cleanKey = String(key || '').replace(/^\/+/, '');
  let url = base + '/';
  if (cleanKey) url += encodeS3Path(cleanKey);
  const qs = canonicalQueryString(q);
  if (qs) url += '?' + qs;

  const body = opts.body;
  if (ossSignVersion(cfg) === 'v4') {
    const headers = await ossV4AuthHeaders(cfg, method, cleanKey, q, {
      contentType: opts.contentType,
    });
    return requestUrl({ url: url, method: method, headers: headers, body: body, throw: false });
  }

  const ak = (cfg.accessKeyId || '').trim();
  const sk = (cfg.secretAccessKey || '').trim();
  if (!ak || !sk) throw new Error('未填写 AccessKey ID / Secret');

  const date = new Date().toUTCString();
  let resource = cleanKey ? '/' + bucket + '/' + cleanKey : '/' + bucket + '/';
  const subs = (opts.subresources || []).filter((k) => q[k] !== undefined);
  if (subs.length) {
    const subKeys = subs.slice().sort();
    resource += '?' + subKeys.map((k) => (q[k] === '' || q[k] === null ? k : k + '=' + q[k])).join('&');
  }
  const contentType = opts.contentType || '';
  const stringToSign = method + '\n\n' + contentType + '\n' + date + '\n' + resource;
  const signature = await hmacSha1Base64(sk, stringToSign);

  const headers = {
    Date: date,
    Authorization: 'OSS ' + ak + ':' + signature,
  };
  if (contentType) headers['Content-Type'] = contentType;

  return requestUrl({ url: url, method: method, headers: headers, body: body, throw: false });
}

/** 列出桶内全部对象（自动翻页，最多 50 页 × 1000） */
async function ossListAll(cfg) {
  const out = [];
  let marker = '';

  for (let page = 0; page < 50; page++) {
    const query = { 'max-keys': '1000' };
    if (marker) query.marker = marker;
    const res = await ossRequest(cfg, 'GET', '', query);
    if (res.status !== 200) {
      throw new Error('列举对象失败（HTTP ' + res.status + '）' + extractOssError(res.text));
    }

    const xml = res.text || '';
    const blocks = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) || [];
    for (const block of blocks) {
      const key = (/<Key>([\s\S]*?)<\/Key>/.exec(block) || [])[1];
      const size = Number((/<Size>(\d+)<\/Size>/.exec(block) || [])[1] || 0);
      if (key) out.push({ key: decodeXmlEntities(key), size: size });
    }

    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) break;
    const next = (/<NextMarker>([\s\S]*?)<\/NextMarker>/.exec(xml) || [])[1];
    if (!next) break;
    marker = decodeXmlEntities(next);
  }
  return out;
}

/** 删除一个对象 */
async function ossDelete(cfg, key) {
  const res = await ossRequest(cfg, 'DELETE', key);
  if (res.status < 200 || res.status >= 300) {
    throw new Error('OSS 删除失败（HTTP ' + res.status + '）' + extractOssError(res.text));
  }
}

/** 把 Blob 按 90° 倍数旋转并重新导出（批量旋转用） */
async function rotateBlob(blob, degrees) {
  const bitmap = await createImageBitmap(blob);
  const rot = ((degrees % 360) + 360) % 360;
  const swap = rot === 90 || rot === 270;

  const canvas = document.createElement('canvas');
  canvas.width = swap ? bitmap.height : bitmap.width;
  canvas.height = swap ? bitmap.width : bitmap.height;

  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((rot * Math.PI) / 180);
  ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
  ctx.restore();

  const mime = blob.type === 'image/png' ? 'image/png' : 'image/jpeg';
  return new Promise((resolve) => canvas.toBlob(resolve, mime, 0.92));
}

/* =============================================================================
 * 四、插件主体
 * ========================================================================== */

class MultimediaAutoUploadPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    UI_LANG = detectUiLanguage(this.settings.language);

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
    this._settingTab = new MultimediaSettingTab(this.app, this);
    this.addSettingTab(this._settingTab);

    // ---- C：渲染时重新签名 ----
    // 笔记里存的签名可能已经过期，但每次显示时都会现签一个 24 小时的新地址，
    // 所以只要在 Obsidian 里打开，图片/视频就一直能看。
    this._signCache = new Map();

    // 方式一：markdown 后处理（打开笔记时首次渲染走这条）
    this.registerMarkdownPostProcessor((el) => {
      this.upgradeRenderedMedia(el);
    });

    // 方式二：监听 DOM 的 src 变化（原地修改链接、长期开着同一篇笔记时走这条）
    this.startMediaWatcher();

    // ---- 图片右键菜单：旋转 / 复制链接 / 移除 / 重置大小 ----
    // 用原生 addEventListener 确保是捕获阶段，能抢在 Obsidian 自带菜单之前
    const onContextMenu = (evt) => this.onMediaContextMenu(evt);
    document.addEventListener('contextmenu', onContextMenu, true);
    this.register(() => document.removeEventListener('contextmenu', onContextMenu, true));

    // ---- B：只对「当前打开着的笔记」做定期检查 ----
    // 检查的是链接里的 Expires 时间戳（本地判断，不发请求、不产生流量）。
    this.app.workspace.onLayoutReady(() => {
      this.refreshOpenNotes();
    });
    this.registerInterval(
      window.setInterval(() => {
        this.refreshOpenNotes();
      }, 30 * 60 * 1000)
    );

    // ---- 状态栏：上传进度 ----
    try {
      this._statusBarEl = this.addStatusBarItem();
      this._statusBarEl.style.display = 'none';
    } catch (e) {}

    // ---- 本地附件一键上云 ----
    this.addLocalizedCommand({
      id: 'upload-local-attachments-note',
      name: '上传当前笔记的本地附件到云端',
      editorCallback: (editor) => {
        this.uploadLocalAttachmentsInEditor(editor);
      },
    });
    this.addLocalizedCommand({
      id: 'upload-local-attachments-vault',
      name: '上传整个仓库的本地附件到云端',
      callback: () => {
        this.uploadLocalAttachmentsInVault();
      },
    });

    // 私有桶（预签名链接）会过期，提供一个命令一次性续期当前笔记里的链接
    this.addLocalizedCommand({
      id: 'refresh-presigned-links',
      name: '重新签发私有链接（当前笔记）',
      editorCallback: (editor) => {
        this.refreshPresignedLinks(editor);
      },
    });

    // 把旧的图床链接（如雨云）换成 OSS 链接，需要先在设置里填「旧图床前缀」
    this.addLocalizedCommand({
      id: 'rewrite-legacy-links',
      name: '替换旧图床链接（当前笔记）',
      editorCallback: (editor) => {
        this.rewriteLegacyLinks(editor);
      },
    });

    this.addLocalizedCommand({
      id: 'rewrite-legacy-links-vault',
      name: '替换整个仓库的旧图床链接',
      callback: () => {
        this.rewriteLegacyLinksInVault();
      },
    });

    // 批量旋转当前笔记里的 OSS 图片
    this.addLocalizedCommand({
      id: 'batch-rotate-images',
      name: '批量旋转当前笔记的图片',
      callback: () => {
        this.chooseBatchRotate();
      },
    });

    // 对比桶内对象与笔记引用，清理没人引用的对象
    this.addLocalizedCommand({
      id: 'cleanup-orphan-objects',
      name: '清理云端未被引用的对象（死链）',
      callback: () => {
        this.cleanupOrphanObjects();
      },
    });

    // 全仓库：把已过期或 24 小时内过期的签名链接批量重签
    this.addLocalizedCommand({
      id: 'refresh-expiring-links-vault',
      name: '刷新整个仓库即将过期的链接',
      callback: () => {
        this.refreshExpiringLinksInVault();
      },
    });

    // 主密码锁定 / 解锁
    this.addLocalizedCommand({
      id: 'master-password-lock',
      name: '锁定主密码（清除内存中的密钥）',
      callback: () => this.lockMasterPassword(),
    });
    this.addLocalizedCommand({
      id: 'master-password-unlock',
      name: '解锁主密码',
      callback: () => this.openUnlockModal(),
    });
    this.addLocalizedCommand({
      id: 'multipart-cleanup',
      name: '清理未完成的分片上传',
      callback: () => this.cleanupUnfinishedMultipart(),
    });

    // 启动时如果密钥已加密，弹窗要求输入主密码解锁
    if (this.settings._encryption) {
      this.app.workspace.onLayoutReady(() => {
        if (this.isLocked()) this.openUnlockModal();
      });
    }
  }

  addLocalizedCommand(cmd) {
    if (cmd && typeof cmd.name === 'string') cmd.name = tt(cmd.name);
    this.addCommand(cmd);
  }

  /* ------------------------- 设置读写 / 主密码加密 ------------------------- */

  async loadSettings() {
    const data = (await this.loadData()) || {};
    // Object.assign 到新对象，避免缺字段时把默认值对象本身改掉；嵌套对象要单独深合并
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    this.settings.s3 = Object.assign({}, DEFAULT_SETTINGS.s3, data.s3 || {});
    this.settings.oss = Object.assign({}, DEFAULT_SETTINGS.oss, data.oss || {});
    this.settings._multipart = data._multipart && typeof data._multipart === 'object' ? data._multipart : {};
    this.settings._encryption = data._encryption || null;
    this._masterKey = null;
    this._masterPassword = '';
    if (this.settings._encryption) {
      // 加密字段只存在密文里，内存先留空，解锁后再填回
      this.settings.oss.accessKeyId = '';
      this.settings.oss.secretAccessKey = '';
      this.settings.s3.accessKeyId = '';
      this.settings.s3.secretAccessKey = '';
    }
  }

  /** 是否已设置主密码且当前处于锁定状态 */
  isLocked() {
    return !!(this.settings && this.settings._encryption && !this._masterKey);
  }

  hasEncryption() {
    return !!(this.settings && this.settings._encryption);
  }

  clearSecretFieldsInMemory() {
    if (!this.settings) return;
    if (this.settings.oss) {
      this.settings.oss.accessKeyId = '';
      this.settings.oss.secretAccessKey = '';
    }
    if (this.settings.s3) {
      this.settings.s3.accessKeyId = '';
      this.settings.s3.secretAccessKey = '';
    }
  }

  /** 写入 data.json：有主密码时把 AK/SK 加密，明文不落盘 */
  async persistData() {
    const data = JSON.parse(JSON.stringify(this.settings));
    if (this.settings._encryption) {
      if (this._masterKey) {
        const enc = await encryptSecrets(collectSecretPayload(this.settings), this._masterKey);
        const envelope = Object.assign({}, this.settings._encryption, { iv: enc.iv, ciphertext: enc.ciphertext });
        data._encryption = envelope;
        this.settings._encryption = envelope;
      } else {
        // 锁定状态：保留原密文，绝不把空字符串当成密钥覆盖
        data._encryption = this.settings._encryption;
      }
      // 明文 AK/SK 永不落盘
      if (data.oss) {
        delete data.oss.accessKeyId;
        delete data.oss.secretAccessKey;
      }
      if (data.s3) {
        delete data.s3.accessKeyId;
        delete data.s3.secretAccessKey;
      }
    } else {
      delete data._encryption;
    }
    await this.saveData(data);
  }

  async saveSettings() {
    await this.persistData();
    // 配置变了（域名/密钥/有效期），之前缓存的签名作废
    if (this._signCache) this._signCache.clear();
  }

  /** 设置主密码（首次启用或修改密码） */
  async setMasterPassword(password, isChange) {
    const pwd = String(password || '');
    if (pwd.length < 4) throw new Error('主密码至少 4 位');
    if (isChange && this.isLocked()) throw new Error('请先解锁当前主密码');
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iterations = PBKDF2_ITERATIONS;
    const key = await deriveMasterKey(pwd, salt, iterations);
    const enc = await encryptSecrets(collectSecretPayload(this.settings), key);
    this._masterKey = key;
    this._masterPassword = pwd;
    this.settings._encryption = {
      version: 1,
      algorithm: 'AES-GCM',
      kdf: 'PBKDF2-SHA256',
      iterations: iterations,
      salt: bytesToBase64(salt),
      iv: enc.iv,
      ciphertext: enc.ciphertext,
    };
    await this.persistData();
    if (this._signCache) this._signCache.clear();
  }

  /** 用主密码解锁，成功返回 true；密码错误返回 false */
  async tryUnlock(password) {
    if (!this.settings._encryption) return true;
    const env = this.settings._encryption;
    const key = await deriveMasterKey(password, base64ToBytes(env.salt), env.iterations);
    const payload = await decryptSecrets(env, key);
    applySecretPayload(this.settings, payload);
    this._masterKey = key;
    this._masterPassword = String(password || '');
    if (this._signCache) this._signCache.clear();
    return true;
  }

  /** 立即锁定：清空内存中的密钥与明文 AK/SK（data.json 仍保留密文） */
  lockMasterPassword() {
    if (!this.settings._encryption) {
      new Notice('尚未设置主密码');
      return;
    }
    this._masterKey = null;
    this._masterPassword = '';
    this.clearSecretFieldsInMemory();
    if (this._signCache) this._signCache.clear();
    new Notice('已锁定主密码');
  }

  /** 移除加密：要求当前已解锁，明文写回 data.json */
  async disableEncryption() {
    if (!this.settings._encryption) return;
    if (this.isLocked()) throw new Error('请先解锁');
    this.settings._encryption = null;
    this._masterKey = null;
    this._masterPassword = '';
    await this.persistData();
    new Notice('已移除主密码加密（密钥将以明文保存在 data.json）');
  }

  isLockedNotice() {
    if (!this.isLocked()) return false;
    new Notice('已锁定：请先在插件设置里输入主密码解锁，或运行命令「解锁主密码」');
    return true;
  }

  openUnlockModal() {
    if (!this.settings._encryption) {
      new Notice('尚未设置主密码');
      return;
    }
    if (!this.isLocked()) {
      new Notice('已经解锁');
      return;
    }
    const self = this;
    new MasterPasswordModal(this.app, {
      title: '解锁主密码',
      desc: '请输入主密码以解密 AccessKey（AK/SK）。',
      submitText: '解锁',
      requireConfirm: false,
      onSubmit: async (pwd) => {
        await self.tryUnlock(pwd);
        new Notice('已解锁');
        self.refreshSettingTab();
        self.refreshOpenNotes();
      },
    }).open();
  }

  openSetMasterPassword(isChange) {
    if (this.isLocked()) {
      new Notice('请先解锁当前主密码');
      this.openUnlockModal();
      return;
    }
    const self = this;
    new MasterPasswordModal(this.app, {
      title: isChange ? '修改主密码' : '设置主密码',
      desc: '设置后 AccessKey ID / Secret 会加密保存到 data.json；每次启动 Obsidian 需要输入主密码解锁。忘记密码无法找回。',
      submitText: isChange ? '修改并加密' : '加密保存',
      requireConfirm: true,
      onSubmit: async (pwd) => {
        await self.setMasterPassword(pwd, isChange);
        new Notice(isChange ? '已修改主密码' : '已启用主密码加密');
        self.refreshSettingTab();
      },
    }).open();
  }

  openDisableEncryption() {
    if (!this.hasEncryption()) return;
    if (this.isLocked()) {
      new Notice('请先解锁再移除主密码');
      this.openUnlockModal();
      return;
    }
    const self = this;
    new ConfirmModal(
      this.app,
      '移除主密码加密',
      ['移除后 AccessKey ID / Secret 会以明文保存在插件目录的 data.json。', '确定要移除吗？'],
      async () => {
        try {
          await self.disableEncryption();
          self.refreshSettingTab();
        } catch (err) {
          new Notice('移除失败：' + ((err && err.message) || err));
        }
      },
      '移除加密'
    ).open();
  }

  refreshSettingTab() {
    try {
      const tab = this._settingTab;
      if (tab && tab.containerEl && tab.containerEl.isConnected && typeof tab.display === 'function') {
        tab.display();
        return;
      }
      const legacy = this.app.setting && this.app.setting.pluginTabs
        ? this.app.setting.pluginTabs.find((t) => t.plugin === this)
        : null;
      if (legacy && typeof legacy.display === 'function') legacy.display();
    } catch (e) {}
  }

  /** 清理未完成的分片上传：尝试 AbortMultipartUpload 并删除本地断点记录 */
  async cleanupUnfinishedMultipart() {
    if (this.settings.provider !== 'oss') {
      new Notice('仅 OSS 上传方式可用');
      return;
    }
    if (this.isLockedNotice()) return;
    const map = this.settings._multipart || {};
    const keys = Object.keys(map);
    if (!keys.length) {
      new Notice('没有未完成的分片上传');
      return;
    }
    const notice = new Notice('正在取消未完成的分片上传…', 0);
    let ok = 0;
    let fail = 0;
    try {
      for (let i = 0; i < keys.length; i++) {
        const st = map[keys[i]];
        notice.setMessage('取消 (' + (i + 1) + '/' + keys.length + ')：' + (st && st.key ? st.key : ''));
        try {
          if (st && st.key && st.uploadId) {
            const res = await ossRequest(this.settings.oss, 'DELETE', st.key, { uploadId: st.uploadId }, { subresources: ['uploadId'] });
            if (res.status >= 200 && res.status < 300 || res.status === 404) ok += 1;
            else fail += 1;
          } else {
            ok += 1;
          }
          delete this.settings._multipart[keys[i]];
        } catch (err) {
          fail += 1;
          console.error('[multimedia-auto-upload] 取消失败：', err);
        }
      }
      await this.persistData();
    } finally {
      notice.hide();
    }
    new Notice('已清理分片断点：成功 ' + ok + ' 个' + (fail ? '，失败 ' + fail + ' 个' : ''));
  }

  onunload() {
    // 事件都通过 registerEvent 注册，Obsidian 会自动解绑
    this._masterKey = null;
    this._masterPassword = '';
  }

  /* ------------------------- 事件拦截 ------------------------- */

  /** 粘贴：剪贴板里是图片 / 音视频时接管 */
  onEditorPaste(evt, editor, view) {
    if (evt.defaultPrevented) return; // 已被其它插件处理，放行
    if (this.isLocked()) {
      this.isLockedNotice();
      return; // 不 preventDefault，让 Obsidian 按默认保存到本地
    }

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
    if (this.isLocked()) {
      this.isLockedNotice();
      return;
    }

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
    this._uploadCancelRequested = false;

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

    // 取消按钮（notice.noticeEl 是可点击的通知容器）
    try {
      const btn = notice.noticeEl.createEl('button', { text: tt('取消') });
      btn.style.marginLeft = '8px';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this._uploadCancelRequested = true;
        if (ACTIVE_XHR) {
          try {
            ACTIVE_XHR.abort();
          } catch (err) {}
        }
      });
    } catch (e) {
      // 老版本没有 noticeEl 时忽略
    }

    this.statusStart(total);
    let cancelled = false;

    try {
      for (let i = 0; i < total; i++) {
        if (this._uploadCancelRequested) {
          cancelled = true;
          break;
        }

        const task = tasks[i];
        const prefixText = '正在上传 (' + (i + 1) + '/' + total + ')：' + task.name;
        notice.setMessage(prefixText);
        this.statusProgress(i, total, 0);

        let url = null;
        let lastError = null;

        // 进度回调：XHR 会高频触发，做一点节流，避免 Notice 刷新太频繁
        let lastPct = -1;
        const onProgress = (ratio) => {
          const pct = Math.round(ratio * 100);
          if (pct === lastPct) return;
          lastPct = pct;
          notice.setMessage(prefixText + '　' + pct + '%');
          this.statusProgress(i, total, ratio * 100);
        };

        try {
          // 图片预处理（压缩 / 转 WebP / 去 EXIF；全关时原样返回）
          let sendFile = task.file;
          let sendName = task.name;
          try {
            const prepared = await this.prepareImage(task.file, task.name);
            sendFile = prepared.file;
            sendName = prepared.name;
          } catch (prepErr) {
            console.error('[multimedia-auto-upload] 图片预处理失败，按原图上传：', prepErr);
          }

          if (this._uploadCancelRequested) {
            cancelled = true;
            this.replaceFirst(editor, task.placeholder, '');
            break;
          }

          // 按当前 provider 上传（PicList / S3 / 阿里云 OSS）
          url = await this.uploadFile(sendFile, sendName, onProgress, task.file);
        } catch (err) {
          lastError = err;
          if (err && err.__cancelled) {
            cancelled = true;
          } else if (this.settings.provider === 'piclist') {
            // 只有 PicList 模式才有「让 PicList 直接读本地路径」的兜底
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
        }

        if (cancelled) {
          this.replaceFirst(editor, task.placeholder, '');
          break;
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
      this.statusEnd();
      if (cancelled || this._uploadCancelRequested) {
        // 取消后清理尚未处理的占位符
        for (let i = 0; i < tasks.length; i++) {
          if (editor.getValue().indexOf(tasks[i].placeholder) !== -1) {
            this.replaceFirst(editor, tasks[i].placeholder, '');
          }
        }
        new Notice('已取消上传');
      }
      this._uploadCancelRequested = false;
    }
  }

  /* ------------------------- 状态栏 / 图片预处理 / 备份原图 ------------------------- */

  statusStart(total) {
    this._uploadState = { index: 0, total: total, pct: 0 };
    this.renderStatus();
  }

  statusProgress(index, total, pct) {
    this._uploadState = { index: index, total: total, pct: pct };
    this.renderStatus();
  }

  statusEnd() {
    this._uploadState = null;
    this.renderStatus();
  }

  renderStatus() {
    const el = this._statusBarEl;
    if (!el) return;
    const st = this._uploadState;
    if (!st) {
      el.setText('');
      el.style.display = 'none';
      return;
    }
    el.style.display = '';
    el.setText('⬆ ' + (st.index + 1) + '/' + st.total + ' · ' + Math.round(st.pct) + '%');
  }

  /**
   * 上传前图片预处理（仅 OSS 模式）：
   *  - compressImages: 压缩为 JPEG/WebP（按 imageQuality 质量）
   *  - convertWebp: 转成 WebP（扩展名一起改）
   *  - maxImageWidth: 超过时等比缩小
   *  - stripExif: 重新编码（canvas 导出会丢掉 EXIF/GPS）
   * 三者都关时原样返回。GIF / SVG 不处理（避免破坏动画）。
   */
  async prepareImage(file, name) {
    if (this.settings.provider !== 'oss') return { file: file, name: name };
    const cfg = this.settings.oss;
    const ext = getExtension(name);
    if (['png', 'jpg', 'jpeg', 'webp', 'bmp'].indexOf(ext) === -1) return { file: file, name: name };

    const compress = !!cfg.compressImages;
    const webp = !!cfg.convertWebp;
    const strip = !!cfg.stripExif;
    const maxW = Number(cfg.maxImageWidth) || 0;
    if (!compress && !webp && !strip && !maxW) return { file: file, name: name };

    try {
      const bitmap = await createImageBitmap(file);
      let w = bitmap.width;
      let h = bitmap.height;
      if (maxW > 0 && w > maxW) {
        h = Math.round((h * maxW) / w);
        w = maxW;
      }

      let mime;
      if (webp) mime = 'image/webp';
      else if (ext === 'png') mime = 'image/png';
      else mime = 'image/jpeg';

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (mime === 'image/jpeg') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
      }
      ctx.drawImage(bitmap, 0, 0, w, h);

      const q = Math.min(1, Math.max(0.1, (Number(cfg.imageQuality) || 82) / 100));
      const blob = await new Promise((resolve) =>
        canvas.toBlob(resolve, mime, mime === 'image/png' ? undefined : q)
      );
      if (!blob) return { file: file, name: name };

      const newExt = mime === 'image/webp' ? 'webp' : mime === 'image/jpeg' ? 'jpg' : 'png';
      const newName = name.replace(/\.[^.]+$/, '.' + newExt);
      return { file: blob, name: newName };
    } catch (err) {
      console.error('[multimedia-auto-upload] 图片预处理失败，按原图上传：', err);
      return { file: file, name: name };
    }
  }

  /**
   * 覆盖前把当前云端原图另存到 _originals/<key>（开关 backupOriginal，默认开）。
   * 同 key 会覆盖上一次的备份，始终保留「最近一次修改前」的版本。
   * 返回是否成功（关闭或失败返回 false）。
   */
  async backupOriginal(key, buffer) {
    if (this.settings.provider !== 'oss') return false;
    if (this.settings.oss.backupOriginal === false) return false;
    if (!buffer) return false;
    try {
      if (this.isLocked()) return false;
      const cleanKey = String(key || '').replace(/^\/+/, '');
      if (!cleanKey) return false;
      const backupKey = '_originals/' + cleanKey;
      const type = this.mimeForKey(cleanKey) || 'application/octet-stream';
      await ossPut(this.settings.oss, buffer, backupKey, type);
      return true;
    } catch (err) {
      console.error('[multimedia-auto-upload] 备份原图失败：', err);
      return false;
    }
  }

  /** 从云端取当前原图并备份（旋转/裁剪覆盖前调用） */
  async backupRemoteOriginal(key) {
    if (this.settings.provider !== 'oss') return false;
    if (this.settings.oss.backupOriginal === false) return false;
    try {
      const cfg = this.settings.oss;
      const url = await ossPresign(cfg, key);
      const res = await requestUrl({ url: url, method: 'GET', throw: false });
      if (res.status < 200 || res.status >= 300) {
        throw new Error('HTTP ' + res.status);
      }
      return await this.backupOriginal(key, res.arrayBuffer);
    } catch (err) {
      console.error('[multimedia-auto-upload] 读取原图备份失败：', key, err);
      return false;
    }
  }

  /* ------------------------- 本地附件一键上云 ------------------------- */

  /** 找出文本里指向本地媒体附件的嵌入（![[...]] 与 ![](...)），解析成 TFile（按 index 降序） */
  findLocalAttachments(text, sourcePath) {
    const out = [];
    let m;

    const wik = /!\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
    while ((m = wik.exec(text)) !== null) {
      const target = m[1].trim();
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      out.push({ raw: m[0], index: m.index, target: target, alt: '', type: 'wiki' });
    }

    const md = /!\[([^\]]*)\]\(([^)\n]+)\)/g;
    while ((m = md.exec(text)) !== null) {
      let target = m[2].trim();
      if (target.startsWith('<') && target.endsWith('>')) {
        target = target.slice(1, -1);
      } else {
        target = target.replace(/\s+["'][^"']*["']$/, '');
      }
      if (/^(https?:|data:|app:|obsidian:|#)/i.test(target)) continue;
      out.push({ raw: m[0], index: m.index, target: target, alt: m[1], type: 'md' });
    }

    out.sort((a, b) => b.index - a.index);

    const resolved = [];
    for (let i = 0; i < out.length; i++) {
      const item = out[i];
      let target = item.target;
      try {
        target = decodeURIComponent(target);
      } catch (e) {}
      target = target.split('#')[0];
      if (!target) continue;
      let file = this.app.metadataCache.getFirstLinkpathDest(target, sourcePath || '');
      if (!file || !(file instanceof TFile)) {
        // 兜底：按标准 Markdown 相对路径（./ ../）直接解析
        try {
          const dir = (sourcePath || '').split('/').slice(0, -1).join('/');
          const candidate = normalizePath(
            target.startsWith('/') ? target.slice(1) : dir ? dir + '/' + target : target
          );
          file = this.app.vault.getAbstractFileByPath(candidate);
        } catch (e) {
          file = null;
        }
      }
      if (!file || !(file instanceof TFile)) continue;
      const kind = getMediaKind({ name: file.name, type: '' });
      if (!kind) continue;
      resolved.push({ raw: item.raw, index: item.index, file: file, kind: kind, alt: item.alt });
    }
    return resolved;
  }

  /** 把一个本地 TFile 上传到 OSS，返回云端 URL */
  async uploadLocalFileToOss(file) {
    const buf = await this.app.vault.readBinary(file);
    const type = this.mimeForKey(file.name) || 'application/octet-stream';
    const lastModified = (file.stat && Number(file.stat.mtime)) || 0;
    const fileLike = new File([buf], file.name, { type: type, lastModified: lastModified });
    const genName = makeFileName(fileLike, 0);
    // 同样应用上传前图片预处理（压缩 / WebP / 去 EXIF）
    let sendFile = fileLike;
    let sendName = genName;
    try {
      const prepared = await this.prepareImage(fileLike, genName);
      sendFile = prepared.file;
      sendName = prepared.name;
    } catch (prepErr) {
      console.error('[multimedia-auto-upload] 图片预处理失败，按原图上传：', prepErr);
    }
    return await this.uploadOssFile(sendFile, sendName, null, fileLike);
  }

  /** 当前笔记：把本地媒体附件上传并替换链接 */
  async uploadLocalAttachmentsInEditor(editor) {
    if (this.isLockedNotice()) return;
    if (this.settings.provider !== 'oss') {
      new Notice('仅 OSS 上传方式可用');
      return;
    }
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = view && view.file ? view.file : null;
    const sourcePath = file ? file.path : '';
    const text = editor.getValue();
    const items = this.findLocalAttachments(text, sourcePath);
    if (!items.length) {
      new Notice('当前笔记里没有本地媒体附件');
      return;
    }

    new ConfirmModal(
      this.app,
      '上传本地附件',
      ['将上传 ' + items.length + ' 处本地附件到 OSS 并替换链接。', '原文件保留在本地，不会删除。'],
      async () => {
        const notice = new Notice('上传本地附件…', 0);
        const urlByPath = new Map();
        let current = text;
        let done = 0;
        let fail = 0;
        try {
          for (let i = 0; i < items.length; i++) {
            const it = items[i];
            notice.setMessage('上传本地附件 (' + (i + 1) + '/' + items.length + ')：' + it.file.name);
            try {
              let url = urlByPath.get(it.file.path);
              if (!url) {
                url = await this.uploadLocalFileToOss(it.file);
                urlByPath.set(it.file.path, url);
              }
              current = current.slice(0, it.index) + buildMarkup(it.kind, url, it.alt) + current.slice(it.index + it.raw.length);
              done += 1;
            } catch (err) {
              fail += 1;
              console.error('[multimedia-auto-upload] 本地附件上传失败：', it.file.path, err);
            }
          }
        } finally {
          notice.hide();
        }
        if (done > 0) {
          try {
            if (file) {
              await this.app.vault.process(file, () => current);
            } else {
              editor.setValue(current);
            }
          } catch (err) {
            console.error('[multimedia-auto-upload] 写回笔记失败：', err);
            new Notice('写回笔记失败：' + ((err && err.message) || err));
            return;
          }
        }
        new Notice('本地附件上传完成：成功 ' + done + ' 处' + (fail ? '，失败 ' + fail + ' 处' : ''));
      },
      '开始上传'
    ).open();
  }

  /** 整个仓库：先扫描统计，确认后上传并替换 */
  async uploadLocalAttachmentsInVault() {
    if (this.isLockedNotice()) return;
    if (this.settings.provider !== 'oss') {
      new Notice('仅 OSS 上传方式可用');
      return;
    }

    const files = this.app.vault.getMarkdownFiles();
    const scan = new Notice('正在扫描本地附件…', 0);
    const matched = [];
    let total = 0;
    try {
      for (let i = 0; i < files.length; i++) {
        const text = await this.app.vault.cachedRead(files[i]);
        const items = this.findLocalAttachments(text, files[i].path);
        if (items.length) {
          matched.push(files[i]);
          total += items.length;
        }
        if (i % 20 === 0) scan.setMessage('正在扫描 ' + i + '/' + files.length + '…');
      }
    } finally {
      scan.hide();
    }

    if (!matched.length) {
      new Notice('没有找到本地媒体附件');
      return;
    }

    new ConfirmModal(
      this.app,
      '上传整个仓库的本地附件',
      [
        '将在 ' + matched.length + ' 篇笔记里上传 ' + total + ' 处本地附件到 OSS 并替换链接。',
        '同一个本地文件只会上传一次；原文件保留在本地。',
        '会直接修改笔记内容，建议先备份仓库。',
      ],
      () => this.runVaultLocalUpload(matched),
      '开始上传'
    ).open();
  }

  async runVaultLocalUpload(files) {
    const notice = new Notice('上传本地附件…', 0);
    const urlByPath = new Map();
    let changedFiles = 0;
    let done = 0;
    let fail = 0;

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        notice.setMessage('处理 (' + (i + 1) + '/' + files.length + ')：' + file.name);
        try {
          const text = await this.app.vault.read(file);
          const items = this.findLocalAttachments(text, file.path);
          if (!items.length) continue;
          let current = text;
          for (let j = 0; j < items.length; j++) {
            const it = items[j];
            try {
              let url = urlByPath.get(it.file.path);
              if (!url) {
                url = await this.uploadLocalFileToOss(it.file);
                urlByPath.set(it.file.path, url);
              }
              current = current.slice(0, it.index) + buildMarkup(it.kind, url, it.alt) + current.slice(it.index + it.raw.length);
              done += 1;
            } catch (err) {
              fail += 1;
              console.error('[multimedia-auto-upload] 本地附件上传失败：', it.file.path, err);
            }
          }
          if (current !== text) {
            await this.app.vault.process(file, () => current);
            changedFiles += 1;
          }
        } catch (err) {
          fail += 1;
          console.error('[multimedia-auto-upload] 处理失败：', file.path, err);
        }
      }
    } finally {
      notice.hide();
    }

    new Notice('完成：' + changedFiles + ' 篇笔记，' + done + ' 处附件' + (fail ? '，失败 ' + fail + ' 处' : ''));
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

  /* ------------------------- 上传分发 ------------------------- */

  /** 按当前 provider 上传，返回可直接写进笔记的链接；onProgress 用于进度条 */
  async uploadFile(file, fileName, onProgress, metaFile) {
    if (this.settings.provider === 'oss') {
      return this.uploadOssFile(file, fileName, onProgress, metaFile);
    }
    if (this.settings.provider === 's3') {
      return uploadToS3(this.settings.s3, file, fileName);
    }
    return uploadOneFile(file, fileName, this.settings.uploadUrl);
  }

  /* ------------------------- OSS 分片上传 / 断点续传 ------------------------- */

  /** 分片续传状态的 key：文件名 + 大小 + 修改时间 */
  multipartResumeKey(fileName, file, metaFile) {
    const lm = (metaFile && Number(metaFile.lastModified)) || (file && Number(file.lastModified)) || 0;
    return fileName + '|' + (file && file.size ? file.size : 0) + '|' + lm;
  }

  /** 持久化分片状态（state 传 null 表示删除）。只保留最近 20 个未完成记录 */
  async saveMultipartState(resumeKey, state) {
    if (!this.settings._multipart || typeof this.settings._multipart !== 'object') {
      this.settings._multipart = {};
    }
    if (state) {
      this.settings._multipart[resumeKey] = state;
      const keys = Object.keys(this.settings._multipart);
      if (keys.length > 20) {
        keys.sort((a, b) => (this.settings._multipart[a].createdAt || 0) - (this.settings._multipart[b].createdAt || 0));
        while (keys.length > 20) {
          delete this.settings._multipart[keys.shift()];
        }
      }
    } else {
      delete this.settings._multipart[resumeKey];
    }
    try {
      await this.persistData();
    } catch (err) {
      console.error('[multimedia-auto-upload] 保存分片状态失败：', err);
    }
  }

  /** OSS 上传入口：超过阈值走分片（支持断点续传），否则整文件 PUT */
  async uploadOssFile(file, fileName, onProgress, metaFile) {
    const cfg = this.settings.oss;
    if (!shouldUseOssMultipart(cfg, file)) {
      return uploadToOss(cfg, file, fileName, onProgress);
    }
    return this.uploadOssMultipart(file, fileName, onProgress, metaFile);
  }

  async uploadOssMultipart(file, fileName, onProgress, metaFile) {
    const resumeKey = this.multipartResumeKey(fileName, file, metaFile);
    for (let attempt = 0; attempt < 2; attempt++) {
      const existing = this.settings._multipart ? this.settings._multipart[resumeKey] : null;
      try {
        return await this.runOssMultipart(file, fileName, resumeKey, existing, onProgress);
      } catch (err) {
        const noSuch = err && err.__noSuchUpload;
        if (noSuch && attempt === 0 && !this._uploadCancelRequested) {
          await this.saveMultipartState(resumeKey, null);
          continue;
        }
        throw err;
      }
    }
    throw new Error('分片上传失败');
  }

  async runOssMultipart(file, fileName, resumeKey, existing, onProgress) {
    const cfg = this.settings.oss;
    const type = file.type || 'application/octet-stream';
    const size = file.size;
    let state = existing && existing.uploadId && existing.key && existing.size === size ? existing : null;

    if (!state) {
      const key = ossObjectKey(cfg, fileName);
      const partSize = ossMultipartPartSize(cfg, size);
      const init = await ossRequest(
        cfg,
        'POST',
        key,
        { uploads: '' },
        { contentType: type, subresources: ['uploads'] }
      );
      if (init.status < 200 || init.status >= 300) {
        throw new Error('初始化分片上传失败（HTTP ' + init.status + '）' + extractOssError(init.text));
      }
      const m = /<UploadId>([\s\S]*?)<\/UploadId>/.exec(init.text || '');
      const uploadId = m ? decodeXmlEntities(m[1]).trim() : '';
      if (!uploadId) throw new Error('初始化分片上传失败：未返回 UploadId');
      state = { key: key, uploadId: uploadId, size: size, partSize: partSize, parts: {}, createdAt: Date.now() };
      await this.saveMultipartState(resumeKey, state);
    }
    if (!state.parts || typeof state.parts !== 'object') state.parts = {};
    if (!state.partSize) state.partSize = ossMultipartPartSize(cfg, size);

    const partSize = state.partSize;
    const totalParts = Math.ceil(size / partSize);

    // 断点续传：跳过已经上传完成的分片
    const doneBytes = () => {
      let bytes = 0;
      for (let n = 1; n <= totalParts; n++) {
        if (state.parts[String(n)]) {
          bytes += Math.min(partSize, Math.max(0, size - (n - 1) * partSize));
        }
      }
      return bytes;
    };
    if (onProgress) onProgress(size ? Math.min(1, doneBytes() / size) : 0);

    for (let n = 1; n <= totalParts; n++) {
      if (this._uploadCancelRequested) {
        const e = new Error('已取消上传');
        e.__cancelled = true;
        throw e;
      }
      if (state.parts[String(n)]) continue;

      const start = (n - 1) * partSize;
      const end = Math.min(size, start + partSize);
      const buf = await file.slice(start, end).arrayBuffer();
      const url = await ossPresignPut(cfg, state.key, type, 6 * 3600, {
        partNumber: String(n),
        uploadId: state.uploadId,
      });

      let res = null;
      let fallback = false;
      if (typeof XMLHttpRequest !== 'undefined') {
        try {
          res = await xhrSend('PUT', url, { 'Content-Type': type }, buf, (ratio) => {
            if (onProgress) onProgress((start + ratio * (end - start)) / size);
          });
          if (res.status < 200 || res.status >= 300) {
            const e = new Error('分片 ' + n + '/' + totalParts + ' 上传失败（HTTP ' + res.status + '）' + extractOssError(res.text));
            if (res.status === 404 || /NoSuchUpload/i.test(res.text || '')) e.__noSuchUpload = true;
            throw e;
          }
        } catch (xhrErr) {
          if (!xhrErr || !xhrErr.__fallback) throw xhrErr;
          fallback = true;
        }
      }

      if (fallback || !res) {
        const rr = await requestUrl({
          url: url,
          method: 'PUT',
          headers: { 'Content-Type': type },
          body: buf,
          throw: false,
        });
        if (rr.status < 200 || rr.status >= 300) {
          const e = new Error('分片 ' + n + '/' + totalParts + ' 上传失败（HTTP ' + rr.status + '）' + extractOssError(rr.text));
          if (rr.status === 404 || /NoSuchUpload/i.test(rr.text || '')) e.__noSuchUpload = true;
          throw e;
        }
        res = { status: rr.status, text: rr.text || '', headers: rr.headers || {} };
      }

      if (this._uploadCancelRequested) {
        const e = new Error('已取消上传');
        e.__cancelled = true;
        throw e;
      }

      const h = res.headers || {};
      const etag = h.etag || h.Etag || h.ETag || h['ETag'] || '';
      state.parts[String(n)] = etag ? String(etag).trim() : '';
      await this.saveMultipartState(resumeKey, state);
      if (onProgress) onProgress(Math.min(1, end / size));
    }

    // 某些 CORS 配置不暴露 ETag 响应头：合并前用 ListParts 补全
    const missing = [];
    for (let n = 1; n <= totalParts; n++) {
      if (!state.parts[String(n)]) missing.push(n);
    }
    if (missing.length) {
      try {
        const remote = await ossListParts(cfg, state.key, state.uploadId);
        for (const n of missing) {
          if (remote[String(n)]) state.parts[String(n)] = remote[String(n)];
        }
      } catch (err) {
        const e = new Error('获取分片 ETag 失败：' + ((err && err.message) || err));
        if (err && err.status === 404) e.__noSuchUpload = true;
        throw e;
      }
    }
    for (let n = 1; n <= totalParts; n++) {
      if (!state.parts[String(n)]) {
        const e = new Error('分片 ' + n + ' 缺少 ETag，无法合并');
        throw e;
      }
    }

    const xml = buildCompleteMultipartXml(totalParts, state.parts);
    const complete = await ossRequest(
      cfg,
      'POST',
      state.key,
      { uploadId: state.uploadId },
      { body: xml, contentType: 'application/xml', subresources: ['uploadId'] }
    );
    if (complete.status < 200 || complete.status >= 300) {
      const e = new Error('合并分片失败（HTTP ' + complete.status + '）' + extractOssError(complete.text));
      if (complete.status === 404 || /NoSuchUpload/i.test(complete.text || '')) e.__noSuchUpload = true;
      throw e;
    }

    await this.saveMultipartState(resumeKey, null);
    if (onProgress) onProgress(1);
    if ((cfg.accessMode || 'presigned') === 'public') return ossPublicUrl(cfg, state.key);
    return ossPresign(cfg, state.key);
  }

  /**
   * 私有链接续期（S3 预签名 / OSS URL 签名）：
   * 扫描当前笔记里的签名链接，反推对象 key 后重新签发，再整体替换。
   */
  async refreshPresignedLinks(editor) {
    if (this.isLockedNotice()) return;
    const provider = this.settings.provider;
    if (provider !== 's3' && provider !== 'oss') {
      new Notice('当前上传方式不需要续期');
      return;
    }

    const content = editor.getValue();
    const found = content.match(/https?:\/\/[^\s)"'<>\]]+/g) || [];
    const targets = Array.from(new Set(found)).filter((u) => {
      if (provider === 'oss') return u.indexOf('x-oss-signature=') !== -1 || u.indexOf('OSSAccessKeyId=') !== -1;
      return u.indexOf('X-Amz-Signature=') !== -1;
    });

    if (!targets.length) {
      new Notice('当前笔记里没有需要续期的私有链接');
      return;
    }

    let updated = content;
    let count = 0;

    for (let i = 0; i < targets.length; i++) {
      const oldUrl = targets[i];
      try {
        let freshUrl;
        if (provider === 'oss') {
          const key = extractOssKey(oldUrl);
          freshUrl = await ossPresign(this.settings.oss, key);
        } else {
          const key = extractKeyFromUrl(this.settings.s3, oldUrl);
          freshUrl = await s3PresignGet(this.settings.s3, key, presignSeconds(this.settings.s3));
        }
        if (freshUrl && freshUrl !== oldUrl) {
          updated = updated.split(oldUrl).join(freshUrl);
          count += 1;
        }
      } catch (err) {
        console.error('[multimedia-auto-upload] 续期失败：', oldUrl, err);
      }
    }

    if (count > 0) {
      editor.setValue(updated);
      new Notice('已重新签发 ' + count + ' 条链接');
    } else {
      new Notice('没有链接被更新');
    }
  }

  /**
   * 把笔记里的旧图床链接（例如雨云）批量换成 OSS 链接。
   * 旧链接的路径保持不变（rclone 迁移时保留了目录结构），只换域名并补上新签名。
   */
  async rewriteLegacyLinks(editor) {
    if (this.isLockedNotice()) return;
    const content = editor.getValue();
    const map = await this.buildLegacyMap(content);

    if (!map.length) {
      new Notice('当前笔记里没有匹配的旧链接（检查设置里的「旧图床前缀」）');
      return;
    }

    let updated = content;
    for (const [from, to] of map) updated = updated.split(from).join(to);
    editor.setValue(updated);
    new Notice('已替换 ' + map.length + ' 条旧链接');
  }

  /** 扫描文本里的旧链接，返回 [旧URL, 新URL] 列表（不修改文本） */
  async buildLegacyMap(text) {
    const cfg = this.settings.oss;
    const legacy = (cfg.legacyBaseUrl || '').trim().replace(/\/+$/, '');
    if (!legacy) return [];

    const escaped = legacy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(escaped + '\\/[^\\s)"\'<>\\]]*', 'g');
    const targets = Array.from(new Set(text.match(re) || []));

    const map = [];
    for (const oldUrl of targets) {
      try {
        const key = decodeURIComponent(oldUrl.slice(legacy.length + 1).split('?')[0]);
        const newUrl =
          (cfg.accessMode || 'presigned') === 'public'
            ? ossPublicUrl(cfg, key)
            : await ossPresign(cfg, key);
        if (newUrl && newUrl !== oldUrl) map.push([oldUrl, newUrl]);
      } catch (err) {
        console.error('[multimedia-auto-upload] 生成新链接失败：', oldUrl, err);
      }
    }
    return map;
  }

  /** 全仓库替换：先扫描统计，弹窗确认，再逐个文件改写 */
  async rewriteLegacyLinksInVault() {
    if (this.isLockedNotice()) return;
    const cfg = this.settings.oss;
    const legacy = (cfg.legacyBaseUrl || '').trim().replace(/\/+$/, '');
    if (!legacy) {
      new Notice('请先在设置里填写「旧图床前缀」');
      return;
    }

    const files = this.app.vault.getMarkdownFiles();
    const escaped = legacy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(escaped + '\\/[^\\s)"\'<>\\]]*', 'g');

    const scan = new Notice('正在扫描仓库…', 0);
    const matched = [];
    let linkCount = 0;

    try {
      for (let i = 0; i < files.length; i++) {
        const text = await this.app.vault.cachedRead(files[i]);
        const found = text.match(re);
        if (found && found.length) {
          matched.push(files[i]);
          linkCount += found.length;
        }
        if (i % 20 === 0) scan.setMessage('正在扫描 ' + i + '/' + files.length + '…');
      }
    } finally {
      scan.hide();
    }

    if (!matched.length) {
      new Notice('仓库里没有匹配的旧链接');
      return;
    }

    const self = this;
    new ConfirmModal(
      this.app,
      '替换旧图床链接',
      [
        '将在 ' + matched.length + ' 个文件里替换约 ' + linkCount + ' 条链接。',
        '旧前缀：' + legacy,
        '新地址：' + (cfg.endpoint || '（未设置）'),
        '这会直接修改笔记内容，建议先备份仓库。',
      ],
      () => self.runVaultRewrite(matched)
    ).open();
  }

  async runVaultRewrite(files) {
    const notice = new Notice('开始替换…', 0);
    let changedFiles = 0;
    let changedLinks = 0;
    let failed = 0;

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        notice.setMessage('替换中 (' + (i + 1) + '/' + files.length + ')：' + file.name);
        try {
          const text = await this.app.vault.read(file);
          const map = await this.buildLegacyMap(text);
          if (!map.length) continue;

          const apply = (data) => {
            let out = data;
            for (const [from, to] of map) out = out.split(from).join(to);
            return out;
          };

          if (typeof this.app.vault.process === 'function') {
            await this.app.vault.process(file, apply);
          } else {
            await this.app.vault.modify(file, apply(text));
          }

          changedFiles += 1;
          changedLinks += map.length;
        } catch (err) {
          failed += 1;
          console.error('[multimedia-auto-upload] 替换失败：', file.path, err);
        }
      }
    } finally {
      notice.hide();
    }

    new Notice(
      '完成：' + changedFiles + ' 个文件，' + changedLinks + ' 条链接' + (failed ? '，失败 ' + failed + ' 个' : '')
    );
  }

  /* ------------------------- 渲染时签名 / 自动续期 ------------------------- */

  /** 判断 URL 是否属于当前 OSS 配置，是则返回对象 key */
  ourKeyFromUrl(urlString) {
    if (!urlString) return null;
    try {
      const base = new URL(ossBaseUrl(this.settings.oss));
      const url = new URL(urlString);
      if (url.host !== base.host) return null;
      const key = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
      return key || null;
    } catch (e) {
      return null;
    }
  }

  /** 取一个签名地址（内存缓存；剩余有效期不足 1 小时就重签） */
  async signedUrlFor(key) {
    const now = Date.now() / 1000;
    const hit = this._signCache && this._signCache.get(key);
    if (hit && hit.exp - now > 3600) return hit.url;

    const url = await ossPresign(this.settings.oss, key);
    this.cacheSignedUrl(key, url);
    return url;
  }

  /** 不管缓存，强制重新签发一个地址并更新缓存（批量刷新链接时用） */
  async resignUrlFor(key) {
    const url = await ossPresign(this.settings.oss, key);
    this.cacheSignedUrl(key, url);
    return url;
  }

  cacheSignedUrl(key, url) {
    if (!this._signCache) this._signCache = new Map();
    this._signCache.set(key, { url: url, exp: parseExpires(url) });

    if (this._signCache.size > 800) {
      const oldest = this._signCache.keys().next().value;
      this._signCache.delete(oldest);
    }
  }

  /** C：把渲染出来的 img/video/audio 的 src 换成现签的地址 */
  async upgradeRenderedMedia(el) {
    if (this.isLocked()) return;
    if (this.settings.provider !== 'oss') return;
    if ((this.settings.oss.accessMode || 'presigned') !== 'presigned') return;
    if (this.settings.oss.renderSign === false) return;

    const nodes = el.querySelectorAll('img[src], video[src], audio[src]');
    for (const node of Array.from(nodes)) {
      const src = node.getAttribute('src');
      const key = this.ourKeyFromUrl(src);
      if (!key) continue;
      try {
        const fresh = await this.signedUrlFor(key);
        if (fresh && fresh !== src) node.setAttribute('src', fresh);
      } catch (err) {
        console.error('[multimedia-auto-upload] 渲染时签名失败：', err);
      }
    }
  }

  /** C 的兜底：监听 DOM 里新增的媒体元素和 src 变化（实时预览 / 原地编辑） */
  startMediaWatcher() {
    if (typeof MutationObserver === 'undefined') return;

    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') {
          this.maybeUpgradeNode(record.target);
          continue;
        }
        const added = record.addedNodes;
        if (!added) continue;
        for (const node of Array.from(added)) {
          if (!node || node.nodeType !== 1) continue;
          const tag = node.tagName;
          if (tag === 'IMG' || tag === 'VIDEO' || tag === 'AUDIO') this.maybeUpgradeNode(node);
          if (node.querySelectorAll) {
            node.querySelectorAll('img, video, audio').forEach((child) => this.maybeUpgradeNode(child));
          }
        }
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src'],
    });

    this._mediaObserver = observer;
    this.register(() => observer.disconnect());
  }

  /** 单个节点：是我们的域名、且签名已过期或快过期，就换成新签名 */
  maybeUpgradeNode(node) {
    if (!node || typeof node.getAttribute !== 'function') return;
    if (this.isLocked()) return;
    if (this.settings.provider !== 'oss') return;
    if ((this.settings.oss.accessMode || 'presigned') !== 'presigned') return;
    if (this.settings.oss.renderSign === false) return;

    const src = node.getAttribute('src');
    const key = this.ourKeyFromUrl(src);
    if (!key) return;

    const exp = parseExpires(src);
    // 还早就别动 —— 同时避免"我们改了 src 又触发自己"的循环
    if (exp && exp * 1000 - Date.now() > 3600 * 1000) return;

    this.signedUrlFor(key)
      .then((fresh) => {
        if (fresh && node.getAttribute('src') !== fresh) node.setAttribute('src', fresh);
      })
      .catch((err) => console.error('[multimedia-auto-upload] 自动换签失败：', err));
  }

  /**
   * 找出文本里「已过期或 withinMs 内即将过期」的 OSS 签名链接（去重）。
   * 只认我们 endpoint 域名下、带 OSSAccessKeyId 的 V1 签名链接。
   */
  findExpiringLinks(text, withinMs) {
    const windowMs = typeof withinMs === 'number' ? withinMs : 3600 * 1000;
    const re = /https?:\/\/[^\s)"'<>\]]+/g;
    const seen = new Set();
    const jobs = [];
    let match;

    while ((match = re.exec(text)) !== null) {
      const url = match[0];
      // 只处理 OSS 签名链接（V1 或 V4）
      if (url.indexOf('x-oss-signature=') === -1 && url.indexOf('OSSAccessKeyId=') === -1) continue;
      const key = this.ourKeyFromUrl(url);
      if (!key) continue;

      const exp = parseExpires(url);
      if (exp && exp * 1000 - Date.now() > windowMs) continue; // 还早，跳过
      if (seen.has(url)) continue;
      seen.add(url);
      jobs.push({ url: url, key: key });
    }
    return jobs;
  }

  /**
   * 把单个文件里即将过期/已过期的签名链接重签并写回（返回修改条数）。
   * 用 vault.process 从文件层改写，不动编辑器光标/选区。
   */
  async refreshLinksInFile(file, withinMs) {
    if (this.settings.provider !== 'oss') return 0;
    if ((this.settings.oss.accessMode || 'presigned') !== 'presigned') return 0;

    const text = await this.app.vault.cachedRead(file);
    const jobs = this.findExpiringLinks(text, withinMs);
    if (!jobs.length) return 0;

    for (let i = 0; i < jobs.length; i++) {
      jobs[i].fresh = await this.resignUrlFor(jobs[i].key);
    }

    let changed = 0;
    await this.app.vault.process(file, (data) => {
      let out = data;
      for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        if (!job.fresh || job.fresh === job.url || out.indexOf(job.url) === -1) continue;
        const parts = out.split(job.url);
        changed += parts.length - 1;
        out = parts.join(job.fresh);
      }
      return out;
    });
    return changed;
  }

  /**
   * B：只处理当前打开着的 Markdown 笔记，且跳过正在聚焦的编辑器
   * （有光标/选区的那个可能正在输入，留给下次或渲染时签名兜底）。
   */
  async refreshOpenNotes() {
    if (this.isLocked()) return;
    if (this.settings.provider !== 'oss') return;
    if (this.settings.oss.autoRefresh === false) return;
    if ((this.settings.oss.accessMode || 'presigned') !== 'presigned') return;

    const leaves = this.app.workspace.getLeavesOfType('markdown');
    let total = 0;

    for (let i = 0; i < leaves.length; i++) {
      const view = leaves[i].view;
      if (!view || !view.file) continue;

      // 跳过聚焦中的编辑器
      let focused = false;
      try {
        if (view.editor && typeof view.editor.hasFocus === 'function') {
          focused = view.editor.hasFocus();
        } else if (view.containerEl && document.activeElement) {
          focused = view.containerEl.contains(document.activeElement);
        }
      } catch (e) {
        focused = false;
      }
      if (focused) continue;

      try {
        total += await this.refreshLinksInFile(view.file);
      } catch (err) {
        console.error('[multimedia-auto-upload] 自动续期失败：', err);
      }
    }
    if (total > 0) console.info('[multimedia-auto-upload] 已自动续期 ' + total + ' 条链接');
  }

  /** 全仓库刷新：扫描所有 md，把已过期或 24 小时内过期的链接重签，确认后执行 */
  async refreshExpiringLinksInVault() {
    if (this.isLockedNotice()) return;
    if (this.settings.provider !== 'oss') {
      new Notice('仅 OSS 上传方式可用');
      return;
    }
    if ((this.settings.oss.accessMode || 'presigned') !== 'presigned') {
      new Notice('当前不是私有（签名）模式');
      return;
    }

    const WINDOW = 24 * 3600 * 1000; // 已过期或 24 小时内过期
    const files = this.app.vault.getMarkdownFiles();
    const scan = new Notice('正在扫描仓库里的链接…', 0);
    const matched = [];
    let linkCount = 0;

    try {
      for (let i = 0; i < files.length; i++) {
        const text = await this.app.vault.cachedRead(files[i]);
        const jobs = this.findExpiringLinks(text, WINDOW);
        if (jobs.length) {
          matched.push(files[i]);
          linkCount += jobs.length;
        }
        if (i % 20 === 0) scan.setMessage('正在扫描 ' + i + '/' + files.length + '…');
      }
    } finally {
      scan.hide();
    }

    if (!matched.length) {
      new Notice('没有已过期或 24 小时内过期的链接');
      return;
    }

    new ConfirmModal(
      this.app,
      '刷新即将过期的链接',
      [
        '将在 ' + matched.length + ' 个文件里重新签发 ' + linkCount + ' 条链接（已过期或 24 小时内过期）。',
        '只替换签名地址，不改图片/音视频内容。',
        '建议先备份仓库。',
      ],
      () => this.runVaultRefresh(matched, WINDOW),
      '开始刷新'
    ).open();
  }

  async runVaultRefresh(files, windowMs) {
    const notice = new Notice('正在刷新…', 0);
    let changedFiles = 0;
    let changedLinks = 0;
    let failed = 0;

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        notice.setMessage('刷新中 (' + (i + 1) + '/' + files.length + ')：' + file.name);
        try {
          const n = await this.refreshLinksInFile(file, windowMs);
          if (n > 0) {
            changedFiles += 1;
            changedLinks += n;
          }
        } catch (err) {
          failed += 1;
          console.error('[multimedia-auto-upload] 刷新失败：', file.path, err);
        }
      }
    } finally {
      notice.hide();
    }

    new Notice(
      '完成：' + changedFiles + ' 个文件，' + changedLinks + ' 条链接' + (failed ? '，失败 ' + failed + ' 个' : '')
    );
  }

  /* ------------------------- 图片右键菜单 / 编辑 ------------------------- */

  /** 右键图片：只拦我们自己桶里的媒体 */
  onMediaContextMenu(evt) {
    if (this.settings.provider !== 'oss') return;
    const target = evt.target;
    if (!target || typeof target.closest !== 'function') return;

    const media = target.closest('img, video, audio');
    if (!media) return;

    const src = media.getAttribute('src');
    const key = this.ourKeyFromUrl(src);
    if (!key) return;

    evt.preventDefault();
    evt.stopPropagation();
    this.showMediaMenu(evt, media, key, src);
  }

  mediaLabel(tagName) {
    if (tagName === 'IMG') return '图片';
    if (tagName === 'VIDEO') return '视频';
    if (tagName === 'AUDIO') return '音频';
    return '媒体';
  }

  showMediaMenu(evt, media, key, src) {
    const menu = new Menu();
    const isImage = media.tagName === 'IMG';
    const label = this.mediaLabel(media.tagName);

    if (isImage) {
      menu.addItem((item) =>
        item
          .setTitle('编辑图片（旋转 / 裁剪）')
          .setIcon('rotate-cw')
          .onClick(() => this.openRotateModal(key, src))
      );
    }

    menu.addItem((item) =>
      item
        .setTitle('复制云端链接')
        .setIcon('link')
        .onClick(() => this.copyText(src))
    );

    if (isImage) {
      menu.addItem((item) =>
        item
          .setTitle('复制图片')
          .setIcon('copy')
          .onClick(() => this.copyImageBytes(src))
      );
    } else {
      menu.addItem((item) =>
        item
          .setTitle('另存为…')
          .setIcon('download')
          .onClick(() => this.saveMediaAs(src, key))
      );
      menu.addItem((item) =>
        item
          .setTitle('保存到笔记库')
          .setIcon('folder-input')
          .onClick(() => this.saveMediaToVault(src, key))
      );
    }

    if (isImage) {
      menu.addItem((item) =>
        item
          .setTitle('重置大小')
          .setIcon('maximize')
          .onClick(() => this.resetImageSize(key))
      );
    }

    menu.addItem((item) =>
      item
        .setTitle('移除' + label)
        .setIcon('trash')
        .onClick(() => this.confirmRemoveImage(key, label))
    );

    // 滚动页面 / 滚轮时自动关闭菜单（和 Obsidian 原生菜单行为一致）
    const hide = () => menu.hide();
    const cleanup = () => {
      window.removeEventListener('wheel', hide, true);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide, true);
    };
    window.addEventListener('wheel', hide, true);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide, true);
    menu.onHide(() => cleanup());

    menu.showAtMouseEvent(evt);
  }

  /** 移除媒体前的确认：可选仅移除笔记，或同时删除云端对象 */
  async confirmRemoveImage(key, label) {
    const kind = label || '图片';
    const refs = await this.findKeyReferences(key);
    const lines = ['对象：' + key];

    if (refs > 1) {
      lines.push('注意：仓库里有 ' + refs + ' 篇笔记引用了它，删除云端后其他笔记里的这个' + kind + '也会失效。');
    }
    lines.push('删除云端对象不可恢复（除非桶开启了版本控制）。');

    new RemoveImageModal(this.app, {
      title: '移除' + kind,
      lines: lines,
      onNoteOnly: () => this.removeImage(key),
      onDeleteCloud: async () => {
        try {
          await ossDelete(this.settings.oss, key);
          if (this._signCache) this._signCache.delete(key);
          this.removeImage(key);
          new Notice('已删除云端对象并从笔记移除');
        } catch (err) {
          console.error('[multimedia-auto-upload] 删除云端对象失败：', err);
          new Notice('删除失败：' + ((err && err.message) || err));
        }
      },
    }).open();
  }

  /** 统计仓库里有多少篇笔记引用了这个 key */
  async findKeyReferences(key) {
    const encoded = encodeS3Path(key);
    const files = this.app.vault.getMarkdownFiles();
    let count = 0;

    for (const file of files) {
      try {
        const text = await this.app.vault.cachedRead(file);
        if (text.indexOf(key) !== -1 || text.indexOf(encoded) !== -1) count += 1;
      } catch (e) {
        // 读取失败就跳过
      }
    }
    return count;
  }

  getActiveEditor() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    return view && view.editor ? view.editor : null;
  }

  /** 打开旋转弹窗，保存时覆盖云端对象并更新笔记里的链接 */
  openRotateModal(key, src) {
    if (this.isLockedNotice()) return;
    if (!this.getActiveEditor()) {
      new Notice('请在编辑模式下使用');
      return;
    }

    new RotateImageModal(this.app, {
      src: src,
      onSave: async (blob) => {
        const cfg = this.settings.oss;
        // 覆盖前先备份当前云端原图到 _originals/<key>（失败不阻止保存）
        if (cfg.backupOriginal !== false) {
          const backed = await this.backupRemoteOriginal(key);
          if (!backed) new Notice('原图备份失败，继续覆盖云端图片');
        }
        await ossPut(cfg, await blob.arrayBuffer(), key, blob.type || 'image/jpeg');

        // 覆盖后旧缓存作废，重新签名（URL 变化也能绕过浏览器缓存）
        this._signCache.delete(key);
        const fresh = await this.signedUrlFor(key);
        await this.replaceImageUrlInEditor(key, fresh);
        new Notice(cfg.backupOriginal !== false ? '已保存并覆盖云端图片（原图已备份到 _originals/）' : '已保存并覆盖云端图片');
      },
    }).open();
  }

  /**
   * 把当前笔记里指定 key 的链接替换成新地址。
   * 用 vault.process 从文件层改写（而不是 editor.replaceRange），这样不会移动光标/选区，
   * 实时预览也就不会把图片行展开成源码；改完再把这张图滚回视野中间。
   */
  async replaceImageUrlInEditor(key, freshUrl, keepView) {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = view && view.file;
    if (!file) return false;

    // 先记下图片所在行号，替换完用它滚回视野
    let line = -1;
    const editor = view.editor;
    if (editor) {
      const lines = editor.getValue().split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (this.lineHasKey(lines[i], key)) {
          line = i;
          break;
        }
      }
    }

    let changed = false;
    const re = /https?:\/\/[^\s)"'<>\]]+/g;

    await this.app.vault.process(file, (data) => {
      let done = false;
      return data.replace(re, (url) => {
        if (done || this.ourKeyFromUrl(url) !== key) return url;
        done = true;
        return freshUrl;
      });
    });

    // 确认替换是否发生（重新读一次）
    try {
      const after = await this.app.vault.cachedRead(file);
      changed = after.indexOf(freshUrl) !== -1;
    } catch (e) {
      changed = true;
    }

    if (changed && line >= 0 && keepView !== false) this.scrollToLineSoon(line);
    return changed;
  }

  lineHasKey(lineText, key) {
    const re = /https?:\/\/[^\s)"'<>\]]+/g;
    let match;
    while ((match = re.exec(lineText)) !== null) {
      if (this.ourKeyFromUrl(match[0]) === key) return true;
    }
    return false;
  }

  /** 图片重新加载后把它滚回视野中间（300ms 一次，800ms 再兜底一次） */
  scrollToLineSoon(line) {
    const go = () => {
      try {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        const editor = view && view.editor;
        if (!editor) return;
        const maxLine = typeof editor.lineCount === 'function' ? editor.lineCount() - 1 : line;
        const l = Math.max(0, Math.min(line, maxLine));
        editor.scrollIntoView({ from: { line: l, ch: 0 }, to: { line: l, ch: 0 } }, true);
      } catch (e) {
        // 忽略
      }
    };
    window.setTimeout(go, 300);
    window.setTimeout(go, 800);
  }

  /** 找到某张图在笔记里的那一行 */
  findImageLine(key) {
    const editor = this.getActiveEditor();
    if (!editor) return null;

    const lines = editor.getValue().split('\n');
    for (let i = 0; i < lines.length; i++) {
      const re = /https?:\/\/[^\s)"'<>\]]+/g;
      let match;
      while ((match = re.exec(lines[i])) !== null) {
        if (this.ourKeyFromUrl(match[0]) === key) {
          return { line: i, text: lines[i], url: match[0] };
        }
      }
    }
    return null;
  }

  removeImage(key) {
    const editor = this.getActiveEditor();
    const found = this.findImageLine(key);
    if (!editor || !found) {
      new Notice('没找到对应的媒体');
      return;
    }

    const line = found.text;
    const url = found.url;

    // 1) Markdown 图片语法 ![alt|size](url)
    const md = /!\[[^\]]*\]\([^)]*\)/g;
    let match;
    while ((match = md.exec(line)) !== null) {
      if (match[0].indexOf(url) === -1) continue;
      this.replaceLineWith(editor, found.line, line, line.replace(match[0], ''));
      return;
    }

    // 2) HTML 标签：<img ...> / <video ...>...</video> / <audio ...>...</audio>
    const tag = /<(img|video|audio)\b[^>]*>[\s\S]*?<\/\1>|<img\b[^>]*\/?>/gi;
    while ((match = tag.exec(line)) !== null) {
      if (match[0].indexOf(url) === -1) continue;
      this.replaceLineWith(editor, found.line, line, line.replace(match[0], ''));
      return;
    }

    // 3) 兜底：整行删掉
    editor.replaceRange('', { line: found.line, ch: 0 }, { line: found.line + 1, ch: 0 });
  }

  /** 把某行替换成 next；如果整行变空就连行一起删掉 */
  replaceLineWith(editor, lineNo, oldLine, next) {
    if (next.trim() === '') {
      editor.replaceRange('', { line: lineNo, ch: 0 }, { line: lineNo + 1, ch: 0 });
    } else {
      editor.replaceRange(next, { line: lineNo, ch: 0 }, { line: lineNo, ch: oldLine.length });
    }
  }

  resetImageSize(key) {
    const editor = this.getActiveEditor();
    const found = this.findImageLine(key);
    if (!editor || !found) return;

    const next = found.text.replace(/(!\[[^\]]*?)\|\d+(\]\()/g, '$1$2');
    if (next === found.text) {
      new Notice('这张图没有设置尺寸');
      return;
    }
    editor.replaceRange(next, { line: found.line, ch: 0 }, { line: found.line, ch: found.text.length });
  }

  /**
   * 复制文本到剪贴板：用临时 textarea + execCommand('copy')，
   * 不调用浏览器的异步剪贴板 API（社区审核会把它标成"读取/写入系统剪贴板"）。
   */
  copyText(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();

      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      new Notice(ok ? '已复制链接' : '复制失败');
    } catch (err) {
      console.error('[multimedia-auto-upload] 复制失败：', err);
      new Notice('复制失败');
    }
  }

  /**
   * 复制图片本身（不是链接）到系统剪贴板。
   * 桌面端优先 Electron 原生剪贴板（clipboard.writeImage）；
   * 手机或失败时回退到浏览器异步剪贴板（只接受 PNG，需要 canvas 转一次）。
   */
  async copyImageBytes(src) {
    try {
      const res = await requestUrl({ url: src, method: 'GET' });
      const buf = res.arrayBuffer;

      // 1) 桌面：Electron 原生
      try {
        if (typeof require === 'function' && typeof Buffer !== 'undefined') {
          const electron = require('electron');
          if (electron && electron.clipboard && electron.nativeImage) {
            const img = electron.nativeImage.createFromBuffer(Buffer.from(buf));
            if (img && !img.isEmpty()) {
              electron.clipboard.writeImage(img);
              new Notice('已复制图片');
              return;
            }
          }
        }
      } catch (e) {
        // 继续走浏览器剪贴板
      }

      // 2) 回退：浏览器剪贴板（PNG）
      const blob = new Blob([new Uint8Array(buf)]);
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
      const png = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!png) throw new Error('导出 PNG 失败');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      new Notice('已复制图片');
    } catch (err) {
      console.error('[multimedia-auto-upload] 复制图片失败：', err);
      new Notice('复制图片失败');
    }
  }

  /** 根据扩展名给下载/附件用的 MIME */
  mimeForKey(key) {
    const map = {
      mp4: 'video/mp4',
      webm: 'video/webm',
      mov: 'video/quicktime',
      mkv: 'video/x-matroska',
      m4v: 'video/mp4',
      avi: 'video/x-msvideo',
      mp3: 'audio/mpeg',
      wav: 'audio/wav',
      m4a: 'audio/mp4',
      aac: 'audio/aac',
      flac: 'audio/flac',
      ogg: 'audio/ogg',
      opus: 'audio/ogg',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      svg: 'image/svg+xml',
      avif: 'image/avif',
    };
    return map[getExtension(key)] || 'application/octet-stream';
  }

  /** 音频/视频：另存为本地文件（通过浏览器下载） */
  async saveMediaAs(src, key) {
    try {
      const res = await requestUrl({ url: src, method: 'GET' });
      const blob = new Blob([new Uint8Array(res.arrayBuffer)], { type: this.mimeForKey(key) });
      const name = key.split('/').pop() || 'media';
      const url = URL.createObjectURL(blob);

      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);

      setTimeout(() => URL.revokeObjectURL(url), 30000);
      new Notice('已开始下载：' + name);
    } catch (err) {
      console.error('[multimedia-auto-upload] 另存为失败：', err);
      new Notice('另存为失败：' + ((err && err.message) || err));
    }
  }

  /** 音频/视频：下载后存进笔记库的 media/ 目录，并在光标处插入 ![[...]] */
  async saveMediaToVault(src, key) {
    try {
      const res = await requestUrl({ url: src, method: 'GET' });
      const buf = res.arrayBuffer;

      const baseName = (key.split('/').pop() || 'media').replace(/[\\/:*?"<>|]/g, '_');
      const dot = baseName.lastIndexOf('.');
      const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
      const ext = dot > 0 ? baseName.slice(dot) : '';

      const folder = 'media';
      if (!this.app.vault.getAbstractFileByPath(folder)) {
        try {
          await this.app.vault.createFolder(folder);
        } catch (e) {
          // 已存在
        }
      }

      let path = folder + '/' + baseName;
      let n = 2;
      while (this.app.vault.getAbstractFileByPath(path)) {
        path = folder + '/' + stem + '-' + n + ext;
        n += 1;
      }

      await this.app.vault.createBinary(path, buf);

      const editor = this.getActiveEditor();
      if (editor) editor.replaceSelection('![[' + path + ']]');

      new Notice('已保存到笔记库：' + path);
    } catch (err) {
      console.error('[multimedia-auto-upload] 保存到笔记库失败：', err);
      new Notice('保存到笔记库失败：' + ((err && err.message) || err));
    }
  }

  /* ------------------------- 批量旋转 / 死链清理 ------------------------- */

  /** 当前笔记里出现的 OSS 图片 key（去重、只取图片扩展名） */
  getOssImageKeysInEditor() {
    const editor = this.getActiveEditor();
    if (!editor) return [];

    const text = editor.getValue();
    const re = /https?:\/\/[^\s)"'<>\]]+/g;
    const keys = [];
    const seen = new Set();
    let match;

    while ((match = re.exec(text)) !== null) {
      const key = this.ourKeyFromUrl(match[0]);
      if (!key || seen.has(key)) continue;
      if (!/\.(png|jpe?g|webp|bmp|gif)$/i.test(key)) continue;
      seen.add(key);
      keys.push(key);
    }
    return keys;
  }

  chooseBatchRotate() {
    if (this.isLockedNotice()) return;
    if (this.settings.provider !== 'oss') {
      new Notice('仅 OSS 上传方式可用');
      return;
    }
    if (!this.getActiveEditor()) {
      new Notice('请在编辑模式下使用');
      return;
    }
    const keys = this.getOssImageKeysInEditor();
    if (!keys.length) {
      new Notice('当前笔记里没有 OSS 图片');
      return;
    }
    new BatchRotateModal(
      this.app,
      keys.length,
      (deg) => this.runBatchRotate(deg),
      this.settings.oss.backupOriginal !== false
    ).open();
  }

  async runBatchRotate(deg) {
    const editor = this.getActiveEditor();
    if (!editor) return;

    const keys = this.getOssImageKeysInEditor();
    if (!keys.length) return;

    const notice = new Notice('批量旋转中…', 0);
    let ok = 0;
    let fail = 0;

    try {
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        notice.setMessage('批量旋转 (' + (i + 1) + '/' + keys.length + ')：' + key);
        try {
          const cfg = this.settings.oss;
          const srcUrl = await ossPresign(cfg, key);
          const res = await requestUrl({ url: srcUrl, method: 'GET' });
          const type = /\.png$/i.test(key) ? 'image/png' : 'image/jpeg';
          const origBuffer = res.arrayBuffer;
          const blob = new Blob([new Uint8Array(origBuffer)], { type: type });

          const rotated = await rotateBlob(blob, deg);
          if (!rotated) throw new Error('旋转导出失败');

          // 覆盖前把当前云端原图备份到 _originals/<key>
          if (cfg.backupOriginal !== false) {
            await this.backupOriginal(key, origBuffer);
          }
          await ossPut(cfg, await rotated.arrayBuffer(), key, rotated.type || type);

          if (this._signCache) this._signCache.delete(key);
          await this.replaceImageUrlInEditor(key, await this.signedUrlFor(key));
          ok += 1;
        } catch (err) {
          fail += 1;
          console.error('[multimedia-auto-upload] 批量旋转失败：', key, err);
        }
      }
    } finally {
      notice.hide();
    }

    new Notice('批量旋转完成：成功 ' + ok + ' 张' + (fail ? '，失败 ' + fail + ' 张' : ''));
  }

  /** 对比桶内对象与整个仓库的 Markdown 引用，找出没人引用的对象并删除 */
  async cleanupOrphanObjects() {
    if (this.isLockedNotice()) return;
    if (this.settings.provider !== 'oss') {
      new Notice('仅 OSS 上传方式可用');
      return;
    }

    const scan = new Notice('正在扫描笔记与对象存储…', 0);
    let orphans = [];
    let totalObjects = 0;

    try {
      const linked = new Set();
      const files = this.app.vault.getMarkdownFiles();
      const re = /https?:\/\/[^\s)"'<>\]]+/g;

      for (const file of files) {
        let text = '';
        try {
          text = await this.app.vault.cachedRead(file);
        } catch (e) {
          continue;
        }
        let match;
        while ((match = re.exec(text)) !== null) {
          const key = this.ourKeyFromUrl(match[0]);
          if (key) linked.add(key);
        }
      }

      const objects = await ossListAll(this.settings.oss);
      totalObjects = objects.length;
      // _originals/ 是覆盖前备份，不参与死链清理
      orphans = objects.filter((o) => !linked.has(o.key) && !/^_originals\//.test(o.key));
    } catch (err) {
      console.error('[multimedia-auto-upload] 扫描失败：', err);
      new Notice('扫描失败：' + ((err && err.message) || err));
      return;
    } finally {
      scan.hide();
    }

    if (!orphans.length) {
      new Notice('没有发现未被引用的对象（共 ' + totalObjects + ' 个对象）');
      return;
    }

    new OrphanModal(this.app, orphans, totalObjects, async (selected) => {
      const notice = new Notice('正在删除…', 0);
      let ok = 0;
      let fail = 0;

      try {
        for (let i = 0; i < selected.length; i++) {
          const obj = selected[i];
          notice.setMessage('删除 (' + (i + 1) + '/' + selected.length + ')：' + obj.key);
          try {
            await ossDelete(this.settings.oss, obj.key);
            if (this._signCache) this._signCache.delete(obj.key);
            ok += 1;
          } catch (err) {
            fail += 1;
            console.error('[multimedia-auto-upload] 删除失败：', obj.key, err);
          }
        }
      } finally {
        notice.hide();
      }

      new Notice('删除完成：成功 ' + ok + ' 个' + (fail ? '，失败 ' + fail + ' 个' : ''));
    }).open();
  }

  /* ------------------------- 设置面板用的辅助方法 ------------------------- */

  /** 设置面板里的「测试连接」，按当前 provider 分流 */
  async testConnection() {
    if (this.isLocked()) return { ok: false, message: '主密码已锁定，请先解锁' };
    if (this.settings.provider === 'oss') return this.testOss();
    if (this.settings.provider === 's3') return this.testS3();
    return this.testPicList();
  }

  /**
   * PicList：发心跳请求确认服务在跑。
   * 上传地址是 .../upload，心跳地址是 .../heartbeat（PicList 两者都提供）。
   */
  async testPicList() {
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

  /**
   * S3：真实上传一个几十字节的测试对象。
   * 这样能一次验证 endpoint / region / 密钥 / 写权限，比 HEAD 桶更可靠
   * （很多 R2 令牌只有对象写权限，没有 ListBucket）。
   */
  async testS3() {
    try {
      const cfg = this.settings.s3;
      const key = s3ObjectKey(cfg, '_connectivity-test-' + Date.now() + '.txt');
      const body = new TextEncoder().encode('multimedia-auto-upload connectivity test').buffer;
      await s3Put(cfg, body, key, 'text/plain');
      return { ok: true };
    } catch (err) {
      return { ok: false, message: (err && err.message) || 'S3 上传失败' };
    }
  }

  /** OSS：同样上传一个几十字节的测试对象，验证签名、桶名、写权限 */
  async testOss() {
    try {
      const cfg = this.settings.oss;
      const key = ossObjectKey(cfg, '_connectivity-test-' + Date.now() + '.txt');
      const body = new TextEncoder().encode('multimedia-auto-upload connectivity test').buffer;
      await ossPut(cfg, body, key, 'text/plain');
      return { ok: true };
    } catch (err) {
      return { ok: false, message: (err && err.message) || 'OSS 上传失败' };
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

    // 说明：设置页不加大标题（Obsidian 评审规范：只有一个分组时不要加顶层标题）
    const s = this.plugin.settings;
    const isS3 = s.provider === 's3';
    const isOss = s.provider === 'oss';

    // ---- 0. 界面语言 ----
    new Setting(containerEl)
      .setName('界面语言')
      .setDesc('自动：跟随 Obsidian 语言设置；也可以固定为简体中文或 English。')
      .addDropdown((dd) =>
        dd
          .addOption('auto', '自动（跟随 Obsidian）')
          .addOption('zh', '简体中文')
          .addOption('en', 'English')
          .setValue(s.language || 'auto')
          .onChange(async (value) => {
            s.language = value;
            UI_LANG = detectUiLanguage(value);
            await this.plugin.saveSettings();
            this.display();
          })
      );

    // ---- 1. 上传方式 ----
    new Setting(containerEl)
      .setName('上传方式')
      .setDesc('PicList：调用本机 PicList 服务。S3 兼容存储：内置上传，支持 S3 / R2 / MinIO。阿里云 OSS：原生签名，支持 V1/V4、自定义域名和签名链接续期。')
      .addDropdown((dd) =>
        dd
          .addOption('piclist', 'PicList 本地服务')
          .addOption('s3', 'S3 兼容存储（内置上传）')
          .addOption('oss', '阿里云 OSS（原生签名）')
          .setValue(s.provider)
          .onChange(async (value) => {
            s.provider = value;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    // ---- 2. 上传目标配置 ----
    if (isOss) {
      const cfg = s.oss;

      const addOssText = (key, name, desc, placeholder, password) => {
        new Setting(containerEl)
          .setName(name)
          .setDesc(desc)
          .addText((text) => {
            if (password) text.inputEl.type = 'password';
            text
              .setPlaceholder(placeholder || '')
              .setValue(cfg[key] || '')
              .onChange(async (value) => {
                cfg[key] = (value || '').trim();
                await this.plugin.saveSettings();
              });
          });
      };

      new Setting(containerEl)
        .setName('访问方式')
        .setDesc('私有：用 V1/V4 URL 签名访问，桶保持私有。公开读：桶允许匿名读，链接不带签名。')
        .addDropdown((dd) =>
          dd
            .addOption('presigned', '私有（URL 签名）')
            .addOption('public', '公开读（永久链接）')
            .setValue(cfg.accessMode || 'presigned')
            .onChange(async (value) => {
              cfg.accessMode = value;
              await this.plugin.saveSettings();
              this.display();
            })
        );

      new Setting(containerEl)
        .setName('签名版本')
        .setDesc('V4（OSS4-HMAC-SHA256）：更安全，阿里云推荐，有效期最长 7 天。V1：旧版 HMAC-SHA1 签名，兼容已有链接，有效期可设很长。')
        .addDropdown((dd) =>
          dd
            .addOption('v4', 'V4（推荐）')
            .addOption('v1', 'V1（兼容）')
            .setValue(ossSignVersion(cfg))
            .onChange(async (value) => {
              cfg.signatureVersion = value;
              await this.plugin.saveSettings();
              this.display();
            })
        );

      if (ossSignVersion(cfg) === 'v4') {
        addOssText('region', '地域 Region（V4）', 'Bucket 所在地域，例如 cn-hongkong、cn-hangzhou、cn-shanghai；使用标准 aliyuncs 域名时可自动识别。', 'cn-hongkong');
      }

      if ((cfg.accessMode || 'presigned') === 'presigned') {
        new Setting(containerEl)
          .setName('签名有效期（小时）')
          .setDesc('默认 24 小时。链接很短命，但下面两个开关会让它"用起来不过期"。')
          .addText((text) =>
            text
              .setValue(String(cfg.signHours || 24))
              .onChange(async (value) => {
                const hours = parseInt(value, 10);
                cfg.signHours = isNaN(hours) ? 24 : Math.max(1, hours);
                await this.plugin.saveSettings();
              })
          );

        new Setting(containerEl)
          .setName('渲染时重新签名')
          .setDesc('显示图片/视频的瞬间现签一个地址，笔记里存的是旧签名也没关系。推荐开启。')
          .addToggle((tg) =>
            tg.setValue(cfg.renderSign !== false).onChange(async (value) => {
              cfg.renderSign = value;
              await this.plugin.saveSettings();
            })
          );

        new Setting(containerEl)
          .setName('自动续期（打开的笔记）')
          .setDesc('每 30 分钟把已打开且未在编辑中的笔记里即将过期的链接重签并写回（文件层改写，不移动光标）。可用命令「刷新整个仓库即将过期的链接」手动扫全仓库。')
          .addToggle((tg) =>
            tg.setValue(cfg.autoRefresh !== false).onChange(async (value) => {
              cfg.autoRefresh = value;
              await this.plugin.saveSettings();
            })
          );
      }

      addOssText('endpoint', '访问地址', '自定义域名或默认域名，例：https://cdn.example.com；上传和读取都用它。', 'https://...');
      addOssText('bucket', 'Bucket', '桶名。即使是自定义域名，签名里也需要它。', 'my-bucket');
      addOssText('accessKeyId', 'Access Key ID', 'RAM 子账号的 AccessKey', '');
      addOssText('secretAccessKey', 'Access Key Secret', '明文保存在 data.json，请用最小权限的密钥', '', true);
      addOssText('pathPrefix', '对象名前缀', '相当于目录，默认 obsidian', 'obsidian');

      if ((cfg.accessMode || 'presigned') === 'public') {
        addOssText('publicBaseUrl', '公开访问前缀', '留空则使用上面的访问地址', 'https://cdn.example.com');
      }

      addOssText('legacyBaseUrl', '旧图床前缀（可选）', '用于「替换旧图床链接」命令，例如 https://old-cdn.example.com', 'https://old.example.com');

      // ---- 大文件分片上传 ----
      new Setting(containerEl)
        .setName('分片上传阈值（MB，0 = 关闭）')
        .setDesc('文件大于等于该大小时改用分片上传，支持进度、取消和断点续传（取消/失败后再次粘贴同一文件会从已上传的分片继续）。默认 8。')
        .addText((text) =>
          text
            .setPlaceholder('8')
            .setValue(String(cfg.multipartThresholdMB === undefined ? 8 : cfg.multipartThresholdMB))
            .onChange(async (value) => {
              const n = parseFloat(value);
              cfg.multipartThresholdMB = isNaN(n) ? 8 : Math.max(0, n);
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName('分片大小（MB，1-512）')
        .setDesc('每个分片的大小，默认 8 MB；片数超过 10000 时会自动增大。')
        .addText((text) =>
          text
            .setPlaceholder('8')
            .setValue(String(cfg.partSizeMB || 8))
            .onChange(async (value) => {
              const n = parseInt(value, 10);
              cfg.partSizeMB = isNaN(n) ? 8 : Math.min(512, Math.max(1, n));
              await this.plugin.saveSettings();
            })
        );

      // ---- 覆盖前备份原图 ----
      new Setting(containerEl)
        .setName('覆盖前备份原图')
        .setDesc('旋转、裁剪、批量旋转覆盖云端图片前，把当前原图另存到 _originals/<key>。推荐开启。')
        .addToggle((tg) =>
          tg.setValue(cfg.backupOriginal !== false).onChange(async (value) => {
            cfg.backupOriginal = value;
            await this.plugin.saveSettings();
          })
        );

      // ---- 上传前图片预处理（压缩 / WebP / 去 EXIF）----
      new Setting(containerEl)
        .setName('上传前压缩图片')
        .setDesc('按质量压缩 JPG/WebP（PNG 不转格式时仅缩放/去 EXIF；GIF、SVG 不处理）。仅 OSS 模式生效，也作用于「本地附件上传」。')
        .addToggle((tg) =>
          tg.setValue(!!cfg.compressImages).onChange(async (value) => {
            cfg.compressImages = value;
            await this.plugin.saveSettings();
            this.display();
          })
        );

      new Setting(containerEl)
        .setName('图片质量（1-100）')
        .setDesc('压缩或转 WebP 时使用，默认 82。')
        .addText((text) =>
          text
            .setPlaceholder('82')
            .setValue(String(cfg.imageQuality || 82))
            .onChange(async (value) => {
              const q = parseInt(value, 10);
              cfg.imageQuality = isNaN(q) ? 82 : Math.min(100, Math.max(1, q));
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName('最大宽度（px，0 = 不限制）')
        .setDesc('超过时等比缩小；和压缩/转 WebP 一起生效。')
        .addText((text) =>
          text
            .setPlaceholder('0')
            .setValue(String(cfg.maxImageWidth || 0))
            .onChange(async (value) => {
              const w = parseInt(value, 10);
              cfg.maxImageWidth = isNaN(w) ? 0 : Math.max(0, w);
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName('上传前转成 WebP')
        .setDesc('体积更小（扩展名会一起改为 .webp）；带动画的内容不要开启。')
        .addToggle((tg) =>
          tg.setValue(!!cfg.convertWebp).onChange(async (value) => {
            cfg.convertWebp = value;
            await this.plugin.saveSettings();
            this.display();
          })
        );

      new Setting(containerEl)
        .setName('上传前去 EXIF（含 GPS）')
        .setDesc('重新编码图片以移除 EXIF 等元数据（PNG/JPG/WebP/BMP；GIF、SVG 不处理）。')
        .addToggle((tg) =>
          tg.setValue(!!cfg.stripExif).onChange(async (value) => {
            cfg.stripExif = value;
            await this.plugin.saveSettings();
            this.display();
          })
        );
    } else if (isS3) {
      const cfg = s.s3;

      // 访问方式：公开读 / 私有（预签名）
      new Setting(containerEl)
        .setName('访问方式')
        .setDesc('公开读：桶允许公共读（或前面挂了 CDN），链接永久有效。私有：桶保持私有，插入的是带密钥签名的预签名链接，最长 7 天。')
        .addDropdown((dd) =>
          dd
            .addOption('public', '公开读（永久链接）')
            .addOption('presigned', '私有（预签名链接）')
            .setValue(cfg.accessMode || 'public')
            .onChange(async (value) => {
              cfg.accessMode = value;
              await this.plugin.saveSettings();
              this.display();
            })
        );

      if (cfg.accessMode === 'presigned') {
        new Setting(containerEl)
          .setName('链接有效期（天）')
          .setDesc('SigV4 预签名上限为 7 天。过期后运行命令「重新签发私有链接（当前笔记）」即可续期。')
          .addText((text) =>
            text
              .setPlaceholder('7')
              .setValue(String(cfg.presignDays || 7))
              .onChange(async (value) => {
                const days = parseInt(value, 10);
                cfg.presignDays = Math.min(7, Math.max(1, isNaN(days) ? 7 : days));
                await this.plugin.saveSettings();
              })
          );
      } else {
        new Setting(containerEl)
          .setName('公开访问前缀')
          .setDesc('例如 https://cdn.example.com 或 R2 的 https://pub-xxxx.r2.dev。留空则直接用桶地址（要求桶允许公共读）。')
          .addText((text) =>
            text
              .setPlaceholder('https://cdn.example.com')
              .setValue(cfg.publicBaseUrl || '')
              .onChange(async (value) => {
                cfg.publicBaseUrl = (value || '').trim();
                await this.plugin.saveSettings();
              })
          );
      }

      // 通用文本字段
      const addText = (key, name, desc, placeholder, password) => {
        new Setting(containerEl)
          .setName(name)
          .setDesc(desc)
          .addText((text) => {
            if (password) text.inputEl.type = 'password';
            text
              .setPlaceholder(placeholder || '')
              .setValue(cfg[key] || '')
              .onChange(async (value) => {
                cfg[key] = (value || '').trim();
                await this.plugin.saveSettings();
              });
          });
      };

      addText('endpoint', 'Endpoint', 'S3 服务地址。R2：https://<accountid>.r2.cloudflarestorage.com；MinIO：http://127.0.0.1:9000', 'https://...');
      addText('region', 'Region', 'R2 填 auto；AWS 填具体区域（如 us-east-1）；MinIO 一般填 us-east-1', 'auto');
      addText('bucket', 'Bucket', '存储桶名称', 'my-bucket');
      addText('accessKeyId', 'Access Key ID', '建议使用只有该桶读写权限的密钥', '');
      addText('secretAccessKey', 'Secret Access Key', '会明文保存在插件目录的 data.json，请务必使用权限最小的密钥', '', true);
      addText('pathPrefix', '对象名前缀', '相当于目录，可留空。默认 obsidian，上传后对象名形如 obsidian/文件名.mp4', 'obsidian');

      new Setting(containerEl)
        .setName('Path-style 访问')
        .setDesc('MinIO / R2 / B2 一般保持开启；AWS S3 可以关闭，改用虚拟主机风格（bucket.s3.region.amazonaws.com）。')
        .addToggle((tg) =>
          tg.setValue(!!cfg.pathStyle).onChange(async (value) => {
            cfg.pathStyle = value;
            await this.plugin.saveSettings();
          })
        );

      containerEl.createEl('p', {
        text: tt(
          '提示：私有桶的预签名链接只能续期、不能永久化 —— 想长期有效请把桶接到 CDN 或带令牌的网关，' +
            '然后把地址填进「公开访问前缀」。'
        ),
        cls: 'setting-item-description',
      });
    } else {
      new Setting(containerEl)
        .setName('PicList 上传地址')
        .setDesc('PicList 内置服务的上传接口，默认 http://127.0.0.1:36677/upload。改完立即生效，不需要重启。')
        .addText((text) =>
          text
            .setPlaceholder(DEFAULT_SETTINGS.uploadUrl)
            .setValue(s.uploadUrl)
            .onChange(async (value) => {
              const v = (value || '').trim();
              s.uploadUrl = v || DEFAULT_SETTINGS.uploadUrl;
              await this.plugin.saveSettings();
            })
        );
    }

    // ---- 2.5 主密码加密（保护 data.json 里的 AK/SK）----
    const hasEnc = this.plugin.hasEncryption();
    const locked = this.plugin.isLocked();
    const encSetting = new Setting(containerEl)
      .setName('主密码加密')
      .setDesc(
        !hasEnc
          ? '当前未加密：AccessKey ID / Secret 以明文保存在 data.json。设置主密码后会改用 AES-GCM 加密，启动时需要解锁。'
          : locked
          ? '已加密（当前已锁定）：AccessKey 已加密保存，请解锁后才能上传。'
          : '已加密（当前已解锁）：AccessKey 只在内存中明文存在，写入 data.json 时使用 AES-GCM 加密。'
      );

    if (!hasEnc) {
      encSetting.addButton((btn) =>
        btn.setButtonText('设置主密码').setCta().onClick(() => this.plugin.openSetMasterPassword(false))
      );
    } else if (locked) {
      encSetting
        .addButton((btn) => btn.setButtonText('解锁').setCta().onClick(() => this.plugin.openUnlockModal()))
        .addButton((btn) => btn.setButtonText('移除加密').setWarning().onClick(() => this.plugin.openDisableEncryption()));
    } else {
      encSetting
        .addButton((btn) => btn.setButtonText('修改主密码').onClick(() => this.plugin.openSetMasterPassword(true)))
        .addButton((btn) => btn.setButtonText('立即锁定').onClick(() => {
          this.plugin.lockMasterPassword();
          this.display();
        }))
        .addButton((btn) => btn.setButtonText('移除加密').setWarning().onClick(() => this.plugin.openDisableEncryption()));
    }

    // ---- 3. 图片处理策略 ----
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
          .setValue(s.imageMode)
          .onChange(async (value) => {
            s.imageMode = value;
            await this.plugin.saveSettings();
            this.display(); // 刷新下面「当前生效状态」那一行
          })
      );

    // ---- 4. 当前生效状态（只读）----
    const officialEnabled = this.plugin.isOfficialPluginEnabled();
    const handlesImages = this.plugin.shouldHandleImages();
    const status = [
      tt(officialEnabled ? '官方 Image Auto Upload：已启用' : '官方 Image Auto Upload：未启用'),
      tt(handlesImages ? '图片：由本插件上传' : '图片：不由本插件上传'),
      tt(
        isOss
          ? '音频 / 视频：上传到 OSS（' + (s.oss.bucket || '未配置桶') + '）'
          : isS3
          ? '音频 / 视频：上传到 S3（' + (s.s3.bucket || '未配置桶') + '）'
          : '音频 / 视频：上传到 PicList'
      ),
    ];

    new Setting(containerEl).setName('当前生效状态').setDesc(status.join(' · '));

    // ---- 5. 测试连接 ----
    new Setting(containerEl)
      .setName('测试连接')
      .setDesc(
        isOss
          ? '真实上传一个几十字节的测试对象，验证访问地址、桶名、密钥和写权限。'
          : isS3
          ? '真实上传一个几十字节的测试对象，验证 Endpoint、Region、密钥和写权限。'
          : '向 PicList 发一次心跳请求，确认服务是否在运行。'
      )
      .addButton((btn) =>
        btn
          .setButtonText('测试')
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true).setButtonText('测试中…');
            const result = await this.plugin.testConnection();
            btn.setDisabled(false).setButtonText('测试');
            new Notice(result.ok ? '✅ 连接正常' : '❌ 失败：' + result.message);
          })
      );

    // ---- 6. 恢复默认 ----
    new Setting(containerEl).setName('恢复默认').addButton((btn) =>
      btn
        .setButtonText('重置')
        .setWarning()
        .onClick(async () => {
          const savedEnc = this.plugin.settings._encryption;
          const savedEncKey = this.plugin._masterKey;
          const savedEncPwd = this.plugin._masterPassword;
          this.plugin.settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
          this.plugin.settings._encryption = savedEnc || null;
          this.plugin.settings._multipart = {};
          this.plugin._masterKey = savedEncKey || null;
          this.plugin._masterPassword = savedEncPwd || '';
          await this.plugin.saveSettings();
          this.display();
          new Notice(savedEnc ? '已恢复默认设置（主密码加密保持不变）' : '已恢复默认设置');
        })
    );

    // ---- 7. 说明文字 ----
    containerEl.createEl('p', {
      text: tt(
        '支持的格式 —— 图片：png / jpg / jpeg / gif / webp / bmp / svg / avif；' +
          '音频：mp3 / wav / m4a / aac / flac / ogg / opus；' +
          '视频：mp4 / webm / mov / mkv / m4v / avi。'
      ),
      cls: 'setting-item-description',
    });

    containerEl.createEl('p', {
      text: tt(
        '上传失败时（PicList 未启动、S3 鉴权失败等），插件会弹出提示，并按 Obsidian 的「新附件默认位置」' +
          '把文件保存到本地，插入 ![[路径]]，行为和原生一致。'
      ),
      cls: 'setting-item-description',
    });
  }
}

/* =============================================================================
 * 五·B、主密码弹窗（设置 / 修改 / 解锁）
 * ========================================================================== */

class MasterPasswordModal extends Modal {
  constructor(app, options) {
    super(app);
    this.options = options || {};
    this.password = '';
    this.confirm = '';
    this.busy = false;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: tt(this.options.title || '主密码') });
    if (this.options.desc) contentEl.createEl('p', { text: tt(this.options.desc) });

    new Setting(contentEl).setName('主密码').addText((text) => {
      this.pwdInput = text;
      text.inputEl.type = 'password';
      text.inputEl.autocomplete = 'off';
      text.setPlaceholder('至少 4 位').onChange((v) => {
        this.password = v || '';
      });
      text.inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          this.submit();
        }
      });
    });

    if (this.options.requireConfirm) {
      new Setting(contentEl).setName('确认主密码').addText((text) => {
        text.inputEl.type = 'password';
        text.inputEl.autocomplete = 'off';
        text.setPlaceholder('再输入一次').onChange((v) => {
          this.confirm = v || '';
        });
        text.inputEl.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            this.submit();
          }
        });
      });
    }

    this.errorEl = contentEl.createEl('p');
    this.errorEl.style.color = 'var(--text-error)';
    this.errorEl.style.minHeight = '1.2em';

    new Setting(contentEl)
      .addButton((b) => b.setButtonText('取消').onClick(() => this.close()))
      .addButton((b) => {
        this.submitBtn = b;
        b.setButtonText(this.options.submitText || '确定')
          .setCta()
          .onClick(() => this.submit());
      });

    setTimeout(() => {
      try {
        if (this.pwdInput) this.pwdInput.inputEl.focus();
      } catch (e) {}
    }, 30);
  }

  async submit() {
    if (this.busy) return;
    const pwd = this.password || '';
    if (this.options.requireConfirm && pwd !== (this.confirm || '')) {
      this.errorEl.setText(tt('两次输入不一致'));
      return;
    }
    if (pwd.length < 4) {
      this.errorEl.setText(tt('主密码至少 4 位'));
      return;
    }
    this.busy = true;
    if (this.submitBtn) this.submitBtn.setDisabled(true).setButtonText('处理中…');
    try {
      if (this.options.onSubmit) await this.options.onSubmit(pwd);
      this.close();
    } catch (err) {
      const msg =
        err && (err.name === 'OperationError' || /decrypt|operation/i.test(String(err)))
          ? tt('密码错误或数据已损坏')
          : tt((err && err.message) || String(err));
      this.errorEl.setText(msg);
      this.busy = false;
      if (this.submitBtn) this.submitBtn.setDisabled(false).setButtonText(this.options.submitText || '确定');
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

/* =============================================================================
 * 六、确认弹窗（全仓库替换前的人工确认）
 * ========================================================================== */

class ConfirmModal extends Modal {
  constructor(app, title, lines, onConfirm, confirmText) {
    super(app);
    this.titleText = title;
    this.lines = lines || [];
    this.onConfirm = onConfirm;
    this.confirmText = confirmText || '开始替换';
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: tt(this.titleText) });
    this.lines.forEach((line) => contentEl.createEl('p', { text: tt(line) }));

    new Setting(contentEl)
      .addButton((btn) => btn.setButtonText('取消').onClick(() => this.close()))
      .addButton((btn) =>
        btn
          .setButtonText(this.confirmText)
          .setCta()
          .onClick(() => {
            this.close();
            this.onConfirm();
          })
      );
  }

  onClose() {
    this.contentEl.empty();
  }
}

/* =============================================================================
 * 七、图片编辑弹窗（旋转 + 矩形裁剪；支持鼠标和触屏）
 * ========================================================================== */

class RotateImageModal extends Modal {
  constructor(app, options) {
    super(app);
    this.options = options;
    this.rotation = 0;
    this.bitmap = null;
    this.saving = false;
    this.sel = null; // 裁剪框（当前画布像素坐标 {x,y,w,h}）
    this.dragging = false;
    this.dragStart = null;
    this.startSel = null; // 拖拽开始时的裁剪框（调整大小 / 移动用）
    this.mode = null; // 'new' | 'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
    this._raf = 0;
    this.freeAngle = 0; // 自由角度（±5° 纠偏）
    this._viewW = 0;
    this._viewH = 0;
    this.ratioLock = 'free'; // 'free' | '1:1' | '16:9' | '9:16'
    this.history = [];
    this.historyIndex = -1;
    this._histTimer = 0;
    this._keyHandler = null;
  }

  async onOpen() {
    const { contentEl } = this;
    // 固定窗口宽度，避免旋转后弹窗宽度跟着图变
    this.modalEl.style.width = '720px';
    this.modalEl.style.maxWidth = '92vw';

    contentEl.createEl('h3', { text: tt('编辑图片（旋转 / 裁剪）') });

    // 固定高度的预览舞台：图片按比例缩放居中，旋转时舞台尺寸不变，按钮行也就不会跳
    this.stageEl = contentEl.createEl('div');
    this.stageEl.style.height = 'min(58vh, 460px)';
    this.stageEl.style.display = 'flex';
    this.stageEl.style.alignItems = 'center';
    this.stageEl.style.justifyContent = 'center';
    this.stageEl.style.overflow = 'hidden';
    this.stageEl.style.background = 'var(--background-secondary)';
    this.stageEl.style.borderRadius = '8px';
    this.stageEl.style.margin = '0 0 12px';

    this.canvasEl = this.stageEl.createEl('canvas');
    this.canvasEl.style.maxWidth = '100%';
    this.canvasEl.style.maxHeight = '100%';
    this.canvasEl.style.width = 'auto';
    this.canvasEl.style.height = 'auto';
    this.canvasEl.style.display = 'block';
    this.canvasEl.style.touchAction = 'none'; // 触屏拖拽裁剪时不滚动页面
    this.canvasEl.style.cursor = 'crosshair';

    // 鼠标 + 触屏统一用 pointer 事件
    this.canvasEl.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    this.canvasEl.addEventListener('pointermove', (e) => this.onPointerMove(e));
    this.canvasEl.addEventListener('pointerup', (e) => this.onPointerUp(e));
    this.canvasEl.addEventListener('pointercancel', (e) => this.onPointerUp(e));

    this.hintEl = contentEl.createEl('p', { text: tt('加载中…'), cls: 'setting-item-description' });

    new Setting(contentEl)
      .addButton((b) => b.setButtonText('↺ 左转 90°').onClick(() => this.rotateBy(-90)))
      .addButton((b) => b.setButtonText('↻ 右转 90°').onClick(() => this.rotateBy(90)))
      .addButton((b) => b.setButtonText('⟲ 180°').onClick(() => this.rotateBy(180)))
      .addButton((b) => b.setButtonText('重置裁剪').onClick(() => this.resetCrop()));

    new Setting(contentEl)
      .setName('裁剪比例')
      .setDesc('锁定后拖拽框选和调整大小都会保持比例；自由 = 不限制。')
      .addDropdown((dd) => {
        this.ratioDropdown = dd;
        return dd
          .addOption('free', '自由')
          .addOption('1:1', '1:1 正方形')
          .addOption('16:9', '16:9 横屏')
          .addOption('9:16', '9:16 竖屏')
          .setValue(this.ratioLock)
          .onChange((value) => {
            this.ratioLock = value;
            this.applyRatioToSelection();
            this.recordsHistoryDebounced(0);
            this.updateHint();
            this.render();
          });
      });

    new Setting(contentEl)
      .setName('微调角度（±5° 纠偏）')
      .setDesc('0° 表示不微调；拖动滑块后图片会按角度旋转，边缘补白。')
      .addSlider((s) => {
        this.angleSlider = s;
        s
          .setLimits(-5, 5, 0.1)
          .setValue(0)
          .setDynamicTooltip()
          .onChange((value) => {
            this.freeAngle = value;
            this.sel = null;
            this.render();
            this.updateHint();
            this.recordsHistoryDebounced(300);
          });
      });

    new Setting(contentEl)
      .addButton((b) => {
        this.undoBtn = b;
        b.setButtonText('↶ 撤销').setTooltip('Ctrl/Cmd+Z').setDisabled(true).onClick(() => this.undo());
      })
      .addButton((b) => {
        this.redoBtn = b;
        b.setButtonText('↷ 重做').setTooltip('Ctrl/Cmd+Shift+Z').setDisabled(true).onClick(() => this.redo());
      })
      .addButton((b) => b.setButtonText('取消').onClick(() => this.close()))
      .addButton((b) => {
        this.saveBtn = b;
        b.setButtonText('保存并覆盖').setCta().onClick(() => this.save());
      });

    // 键盘快捷键：Ctrl/Cmd+Z 撤销，Ctrl/Cmd+Shift+Z 或 Ctrl+Y 重做
    this._keyHandler = (evt) => {
      if (!this.modalEl || !document.body.contains(this.modalEl)) return;
      const mod = evt.ctrlKey || evt.metaKey;
      if (!mod) return;
      const k = String(evt.key || '').toLowerCase();
      if (k === 'z') {
        evt.preventDefault();
        evt.stopPropagation();
        if (evt.shiftKey) this.redo();
        else this.undo();
      } else if (k === 'y') {
        evt.preventDefault();
        evt.stopPropagation();
        this.redo();
      }
    };
    document.addEventListener('keydown', this._keyHandler, true);

    try {
      const res = await requestUrl({ url: this.options.src, method: 'GET' });
      const blob = new Blob([new Uint8Array(res.arrayBuffer)]);
      this.mime = blob.type || 'image/jpeg';
      this.bitmap = await createImageBitmap(blob);
      this.history = [this.snapshot()];
      this.historyIndex = 0;
      this.updateHistoryButtons();
      this.updateHint();
      this.render();
    } catch (err) {
      this.hintEl.setText(tt('加载失败：') + ((err && err.message) || err));
      if (this.saveBtn) this.saveBtn.setDisabled(true);
    }
  }

  /* ---------- 裁剪比例 ---------- */

  aspectRatioValue() {
    if (this.ratioLock === '1:1') return 1;
    if (this.ratioLock === '16:9') return 16 / 9;
    if (this.ratioLock === '9:16') return 9 / 16;
    return 0;
  }

  /** 切换比例时，把已有裁剪框调整成新比例（居中、限制在画布内） */
  applyRatioToSelection() {
    const ratio = this.aspectRatioValue();
    if (!ratio || !this.sel || !this.bitmap) return;
    const W = this.canvasEl.width;
    const H = this.canvasEl.height;
    const s = this.sel;
    const cx = s.x + s.w / 2;
    const cy = s.y + s.h / 2;
    let w = s.w;
    let h = w / ratio;
    if (h > H) {
      h = H;
      w = h * ratio;
    }
    if (w > W) {
      w = W;
      h = w / ratio;
    }
    w = Math.max(1, w);
    h = Math.max(1, h);
    let x = cx - w / 2;
    let y = cy - h / 2;
    x = Math.min(Math.max(0, x), Math.max(0, W - w));
    y = Math.min(Math.max(0, y), Math.max(0, H - h));
    this.sel = { x: x, y: y, w: w, h: h };
  }

  /** 根据拖拽起点/当前点生成新裁剪框（支持比例锁定） */
  buildSelectionFromDrag(start, p) {
    const W = this.canvasEl.width;
    const H = this.canvasEl.height;
    const ratio = this.aspectRatioValue();
    const dx = p.x - start.x;
    const dy = p.y - start.y;

    if (!ratio) {
      const x = Math.min(start.x, p.x);
      const y = Math.min(start.y, p.y);
      return { x: x, y: y, w: Math.abs(dx), h: Math.abs(dy) };
    }

    const signX = dx >= 0 ? 1 : -1;
    const signY = dy >= 0 ? 1 : -1;
    const maxW = signX > 0 ? W - start.x : start.x;
    const maxH = signY > 0 ? H - start.y : start.y;
    let w = Math.abs(dx);
    let h = Math.abs(dy);
    if (w / Math.max(h, 1e-6) > ratio) h = w / ratio;
    else w = h * ratio;
    if (w > maxW) {
      w = maxW;
      h = w / ratio;
    }
    if (h > maxH) {
      h = maxH;
      w = h * ratio;
    }
    if (w < 1 || h < 1) return { x: start.x, y: start.y, w: 0, h: 0 };
    const x = signX > 0 ? start.x : start.x - w;
    const y = signY > 0 ? start.y : start.y - h;
    return {
      x: Math.min(Math.max(0, x), Math.max(0, W - w)),
      y: Math.min(Math.max(0, y), Math.max(0, H - h)),
      w: w,
      h: h,
    };
  }

  /** 比例锁定时调整 8 个手柄的 resize */
  resizeWithRatio(s, p, mode, minSize) {
    const W = this.canvasEl.width;
    const H = this.canvasEl.height;
    const ratio = this.aspectRatioValue();
    const isCorner = mode.length === 2;

    if (isCorner) {
      const west = mode.indexOf('w') !== -1;
      const north = mode.indexOf('n') !== -1;
      const anchorX = west ? s.x + s.w : s.x;
      const anchorY = north ? s.y + s.h : s.y;
      let rawW = west ? anchorX - p.x : p.x - anchorX;
      let rawH = north ? anchorY - p.y : p.y - anchorY;
      let w = Math.max(minSize, rawW);
      let h = Math.max(minSize, rawH);
      if (w / h > ratio) h = w / ratio;
      else w = h * ratio;
      const maxW = west ? anchorX : W - anchorX;
      const maxH = north ? anchorY : H - anchorY;
      if (w > maxW) {
        w = maxW;
        h = w / ratio;
      }
      if (h > maxH) {
        h = maxH;
        w = h * ratio;
      }
      if (w > maxW) {
        w = maxW;
        h = w / ratio;
      }
      const x = west ? anchorX - w : anchorX;
      const y = north ? anchorY - h : anchorY;
      return { x: x, y: y, w: w, h: h };
    }

    if (mode === 'e' || mode === 'w') {
      const west = mode === 'w';
      const anchorX = west ? s.x + s.w : s.x;
      const rawW = west ? anchorX - p.x : p.x - anchorX;
      let w = Math.max(minSize, rawW);
      const maxW = west ? anchorX : W - anchorX;
      w = Math.min(w, maxW);
      let h = w / ratio;
      if (h > H) {
        h = H;
        w = h * ratio;
        w = Math.min(w, maxW);
        h = w / ratio;
      }
      const cy = s.y + s.h / 2;
      let y = cy - h / 2;
      y = Math.min(Math.max(0, y), Math.max(0, H - h));
      const x = west ? anchorX - w : anchorX;
      return { x: x, y: y, w: w, h: h };
    }

    // mode === 'n' || 's'
    const north = mode === 'n';
    const anchorY = north ? s.y + s.h : s.y;
    const rawH = north ? anchorY - p.y : p.y - anchorY;
    let h = Math.max(minSize, rawH);
    const maxH = north ? anchorY : H - anchorY;
    h = Math.min(h, maxH);
    let w = h * ratio;
    if (w > W) {
      w = W;
      h = w / ratio;
      h = Math.min(h, maxH);
      w = h * ratio;
    }
    const cx = s.x + s.w / 2;
    let x = cx - w / 2;
    x = Math.min(Math.max(0, x), Math.max(0, W - w));
    const y = north ? anchorY - h : anchorY;
    return { x: x, y: y, w: w, h: h };
  }

  /* ---------- 撤销 / 重做 ---------- */

  snapshot() {
    return {
      rotation: this.rotation,
      freeAngle: this.freeAngle,
      ratioLock: this.ratioLock,
      sel: this.sel ? { x: this.sel.x, y: this.sel.y, w: this.sel.w, h: this.sel.h } : null,
    };
  }

  restore(snap) {
    if (!snap) return;
    this.rotation = snap.rotation || 0;
    this.freeAngle = snap.freeAngle || 0;
    this.ratioLock = snap.ratioLock || 'free';
    this.sel = snap.sel ? { x: snap.sel.x, y: snap.sel.y, w: snap.sel.w, h: snap.sel.h } : null;
    if (this.angleSlider) {
      try {
        this.angleSlider.setValue(this.freeAngle);
      } catch (e) {}
    }
    if (this.ratioDropdown) {
      try {
        this.ratioDropdown.setValue(this.ratioLock);
      } catch (e) {}
    }
    this.updateHint();
    this.render();
    this.updateHistoryButtons();
  }

  recordHistory() {
    if (!this.bitmap) return;
    const snap = this.snapshot();
    const cur = this.history[this.historyIndex];
    if (cur && JSON.stringify(cur) === JSON.stringify(snap)) return;
    this.history = this.history.slice(0, this.historyIndex + 1);
    this.history.push(snap);
    if (this.history.length > 60) this.history.shift();
    this.historyIndex = this.history.length - 1;
    this.updateHistoryButtons();
  }

  recordsHistoryDebounced(delay) {
    if (this._histTimer) clearTimeout(this._histTimer);
    this._histTimer = setTimeout(() => {
      this._histTimer = 0;
      this.recordHistory();
    }, delay || 0);
  }

  undo() {
    if (this.historyIndex <= 0) return;
    this.historyIndex -= 1;
    this.restore(this.history[this.historyIndex]);
  }

  redo() {
    if (this.historyIndex >= this.history.length - 1) return;
    this.historyIndex += 1;
    this.restore(this.history[this.historyIndex]);
  }

  updateHistoryButtons() {
    if (this.undoBtn) this.undoBtn.setDisabled(this.historyIndex <= 0);
    if (this.redoBtn) this.redoBtn.setDisabled(this.historyIndex >= this.history.length - 1);
  }

  /** 旋转（含自由角度）后的画布尺寸 */
  rotatedSize() {
    const swap = this.rotation === 90 || this.rotation === 270;
    const bw = swap ? this.bitmap.height : this.bitmap.width;
    const bh = swap ? this.bitmap.width : this.bitmap.height;

    const deg = this.freeAngle || 0;
    if (!deg) return { w: bw, h: bh };

    const rad = (deg * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    return {
      w: Math.ceil(bw * cos + bh * sin),
      h: Math.ceil(bw * sin + bh * cos),
    };
  }

  /** 生成「90° 旋转 + 自由角度」后的完整画布（预览和保存共用） */
  buildView() {
    const rot = this.rotation;
    const w = this.bitmap.width;
    const h = this.bitmap.height;
    const swap = rot === 90 || rot === 270;
    const bw = swap ? h : w;
    const bh = swap ? w : h;

    const base = document.createElement('canvas');
    base.width = bw;
    base.height = bh;
    const bctx = base.getContext('2d');
    bctx.save();
    bctx.translate(bw / 2, bh / 2);
    bctx.rotate((rot * Math.PI) / 180);
    bctx.drawImage(this.bitmap, -w / 2, -h / 2);
    bctx.restore();

    const deg = this.freeAngle || 0;
    if (!deg) return base;

    const rad = (deg * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    const ow = Math.ceil(bw * cos + bh * sin);
    const oh = Math.ceil(bw * sin + bh * cos);

    const out = document.createElement('canvas');
    out.width = ow;
    out.height = oh;
    const ctx = out.getContext('2d');
    if (this.mime !== 'image/png') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, ow, oh);
    }
    ctx.save();
    ctx.translate(ow / 2, oh / 2);
    ctx.rotate(rad);
    ctx.drawImage(base, -bw / 2, -bh / 2);
    ctx.restore();
    return out;
  }

  /** 提示文字：原图尺寸 → 保存后的尺寸 */
  updateHint() {
    if (!this.bitmap) return;
    const size = this.rotatedSize();
    let out = '';
    if (UI_LANG === 'en') {
      if (this.sel) {
        out =
          'Original ' + this.bitmap.width + ' × ' + this.bitmap.height +
          ' → Saved as ' + Math.round(this.sel.w) + ' × ' + Math.round(this.sel.h) + ' (cropped)';
      } else {
        out =
          'Original ' + this.bitmap.width + ' × ' + this.bitmap.height +
          ' → Saved as ' + size.w + ' × ' + size.h;
      }
      out += '; drag outside to reselect, inside to move, edges/corners to resize';
    } else {
      if (this.sel) {
        out =
          '原图 ' + this.bitmap.width + ' × ' + this.bitmap.height +
          '　→　保存为 ' + Math.round(this.sel.w) + ' × ' + Math.round(this.sel.h) + '（已裁剪）';
      } else {
        out =
          '原图 ' + this.bitmap.width + ' × ' + this.bitmap.height +
          '　→　保存为 ' + size.w + ' × ' + size.h;
      }
      out += '；框外拖动重新框选，框内拖动移动，拖边缘/角调整大小';
    }
    this.hintEl.setText(out);
  }

  rotateBy(deg) {
    this.rotation = (this.rotation + deg + 360) % 360;
    this.sel = null;
    this.updateHint();
    this.render();
    this.recordHistory();
  }

  resetCrop() {
    this.sel = null;
    this.updateHint();
    this.render();
    this.recordHistory();
  }

  /** 鼠标/触摸坐标 → 画布像素坐标（画布被 CSS 缩放过） */
  toCanvasPoint(evt) {
    const rect = this.canvasEl.getBoundingClientRect();
    const scaleX = this.canvasEl.width / rect.width;
    const scaleY = this.canvasEl.height / rect.height;
    return {
      x: (evt.clientX - rect.left) * scaleX,
      y: (evt.clientY - rect.top) * scaleY,
    };
  }

  clampPoint(p) {
    return {
      x: Math.min(Math.max(p.x, 0), this.canvasEl.width),
      y: Math.min(Math.max(p.y, 0), this.canvasEl.height),
    };
  }

  /** 屏幕 10px 对应的画布像素容差（画布被 CSS 缩放过） */
  hitTolerance() {
    const rect = this.canvasEl.getBoundingClientRect();
    const scale = rect.width ? this.canvasEl.width / rect.width : 1;
    return 10 * scale;
  }

  /** 判断鼠标落在裁剪框的哪个部位：8 个边角手柄 / 框内 / 框外 */
  hitTest(p) {
    const s = this.sel;
    if (!s) return 'new';

    const t = this.hitTolerance();
    const inX = p.x >= s.x - t && p.x <= s.x + s.w + t;
    const inY = p.y >= s.y - t && p.y <= s.y + s.h + t;
    if (!inX || !inY) return 'new';

    const nearL = Math.abs(p.x - s.x) <= t;
    const nearR = Math.abs(p.x - (s.x + s.w)) <= t;
    const nearT = Math.abs(p.y - s.y) <= t;
    const nearB = Math.abs(p.y - (s.y + s.h)) <= t;

    if (nearL && nearT) return 'nw';
    if (nearR && nearT) return 'ne';
    if (nearL && nearB) return 'sw';
    if (nearR && nearB) return 'se';
    if (nearL) return 'w';
    if (nearR) return 'e';
    if (nearT) return 'n';
    if (nearB) return 's';
    if (p.x > s.x && p.x < s.x + s.w && p.y > s.y && p.y < s.y + s.h) return 'move';
    return 'new';
  }

  cursorFor(mode) {
    switch (mode) {
      case 'nw':
      case 'se':
        return 'nwse-resize';
      case 'ne':
      case 'sw':
        return 'nesw-resize';
      case 'n':
      case 's':
        return 'ns-resize';
      case 'e':
      case 'w':
        return 'ew-resize';
      case 'move':
        return 'move';
      default:
        return 'crosshair';
    }
  }

  onPointerDown(evt) {
    if (!this.bitmap) return;
    evt.preventDefault();
    try {
      this.canvasEl.setPointerCapture(evt.pointerId);
    } catch (e) {}

    const p = this.clampPoint(this.toCanvasPoint(evt));
    this.mode = this.hitTest(p);
    this.dragging = true;
    this.dragStart = p;
    this.startSel = this.sel ? Object.assign({}, this.sel) : null;

    // 框外按下 = 重新框选
    if (this.mode === 'new') this.sel = null;
  }

  onPointerMove(evt) {
    if (!this.bitmap) return;
    const p = this.clampPoint(this.toCanvasPoint(evt));

    // 没在拖拽时：根据位置更新鼠标指针样式
    if (!this.mode) {
      this.canvasEl.style.cursor = this.cursorFor(this.hitTest(p));
      return;
    }

    evt.preventDefault();
    const start = this.dragStart;
    const s = this.startSel;
    const minSize = Math.max(8, Math.round(this.hitTolerance() * 0.8));

    if (this.mode === 'new') {
      this.sel = this.buildSelectionFromDrag(start, p);
    } else if (this.mode === 'move' && s) {
      const x = Math.min(Math.max(s.x + (p.x - start.x), 0), this.canvasEl.width - s.w);
      const y = Math.min(Math.max(s.y + (p.y - start.y), 0), this.canvasEl.height - s.h);
      this.sel = { x: x, y: y, w: s.w, h: s.h };
    } else if (s) {
      if (this.aspectRatioValue()) {
        this.sel = this.resizeWithRatio(s, p, this.mode, minSize);
      } else {
        let left = s.x;
        let top = s.y;
        let right = s.x + s.w;
        let bottom = s.y + s.h;

        if (this.mode.indexOf('w') !== -1) left = Math.min(p.x, right - minSize);
        if (this.mode.indexOf('e') !== -1) right = Math.max(p.x, left + minSize);
        if (this.mode.indexOf('n') !== -1) top = Math.min(p.y, bottom - minSize);
        if (this.mode.indexOf('s') !== -1) bottom = Math.max(p.y, top + minSize);

        left = Math.max(0, left);
        top = Math.max(0, top);
        right = Math.min(this.canvasEl.width, right);
        bottom = Math.min(this.canvasEl.height, bottom);

        this.sel = { x: left, y: top, w: right - left, h: bottom - top };
      }
    }

    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this.render();
    });
  }

  onPointerUp(evt) {
    if (!this.dragging) return;
    this.dragging = false;
    this.mode = null;
    this.dragStart = null;
    this.startSel = null;
    try {
      this.canvasEl.releasePointerCapture(evt.pointerId);
    } catch (e) {}

    if (this.sel && (this.sel.w < 6 || this.sel.h < 6)) this.sel = null;
    this.updateHint();
    this.render();
    this.recordHistory();
  }

  render() {
    if (!this.bitmap) return;
    const view = this.buildView();
    const size = { w: view.width, h: view.height };

    this.canvasEl.width = size.w;
    this.canvasEl.height = size.h;

    const ctx = this.canvasEl.getContext('2d');
    ctx.clearRect(0, 0, size.w, size.h);
    ctx.drawImage(view, 0, 0);

    // 裁剪框：框外压暗，框边描白
    if (this.sel) {
      const s = this.sel;
      ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
      ctx.fillRect(0, 0, size.w, s.y);
      ctx.fillRect(0, s.y + s.h, size.w, size.h - s.y - s.h);
      ctx.fillRect(0, s.y, s.x, s.h);
      ctx.fillRect(s.x + s.w, s.y, size.w - s.x - s.w, s.h);

      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(2, Math.round(size.w / 400));
      ctx.strokeRect(s.x, s.y, s.w, s.h);

      // 8 个手柄：4 个角 + 4 条边中点
      const hs = Math.max(7, Math.round(size.w / 140));
      const handles = [
        [s.x, s.y],
        [s.x + s.w / 2, s.y],
        [s.x + s.w, s.y],
        [s.x, s.y + s.h / 2],
        [s.x + s.w, s.y + s.h / 2],
        [s.x, s.y + s.h],
        [s.x + s.w / 2, s.y + s.h],
        [s.x + s.w, s.y + s.h],
      ];
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#333333';
      ctx.lineWidth = Math.max(1, Math.round(hs / 7));
      for (const h of handles) {
        const hx = h[0] - hs / 2;
        const hy = h[1] - hs / 2;
        ctx.fillRect(hx, hy, hs, hs);
        ctx.strokeRect(hx, hy, hs, hs);
      }
    }
  }

  async save() {
    if (this.saving || !this.bitmap) return;
    if (this.rotation === 0 && !this.sel && !this.freeAngle) {
      this.close();
      return;
    }

    this.saving = true;
    this.saveBtn.setDisabled(true).setButtonText('保存中…');

    try {
      // 第一步：拿到「90° 旋转 + 自由角度」后的完整画面
      const full = this.buildView();

      // 第二步：有裁剪框就从旋转后的画面里裁出来
      let out = full;
      if (this.sel) {
        const sx = Math.round(this.sel.x);
        const sy = Math.round(this.sel.y);
        const sw = Math.max(1, Math.round(this.sel.w));
        const sh = Math.max(1, Math.round(this.sel.h));
        out = document.createElement('canvas');
        out.width = sw;
        out.height = sh;
        out.getContext('2d').drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh);
      }

      // JPEG 没有透明通道，先铺白底
      const mime = this.mime === 'image/png' ? 'image/png' : 'image/jpeg';
      const finalCanvas = document.createElement('canvas');
      finalCanvas.width = out.width;
      finalCanvas.height = out.height;
      const xctx = finalCanvas.getContext('2d');
      if (mime === 'image/jpeg') {
        xctx.fillStyle = '#ffffff';
        xctx.fillRect(0, 0, finalCanvas.width, finalCanvas.height);
      }
      xctx.drawImage(out, 0, 0);

      const blob = await new Promise((resolve) => finalCanvas.toBlob(resolve, mime, 0.92));
      if (!blob) throw new Error('导出图片失败');

      this.saving = false;
      await this.options.onSave(blob);
      this.close();
    } catch (err) {
      console.error('[multimedia-auto-upload] 保存图片失败：', err);
      new Notice('保存失败：' + ((err && err.message) || err));
      this.saving = false;
      this.saveBtn.setDisabled(false).setButtonText('保存并覆盖');
    }
  }

  onClose() {
    if (this._raf) cancelAnimationFrame(this._raf);
    if (this._histTimer) clearTimeout(this._histTimer);
    if (this._keyHandler) {
      document.removeEventListener('keydown', this._keyHandler, true);
      this._keyHandler = null;
    }
    this.contentEl.empty();
  }
}

/* =============================================================================
 * 八、移除图片确认 / 批量旋转 / 死链清理 弹窗
 * ========================================================================== */

class RemoveImageModal extends Modal {
  constructor(app, options) {
    super(app);
    this.options = options;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: tt(this.options.title || '移除图片') });
    (this.options.lines || []).forEach((line) => contentEl.createEl('p', { text: tt(line) }));

    new Setting(contentEl)
      .addButton((b) => b.setButtonText('取消').onClick(() => this.close()))
      .addButton((b) =>
        b.setButtonText('仅移除笔记').onClick(() => {
          this.close();
          this.options.onNoteOnly();
        })
      )
      .addButton((b) =>
        b
          .setButtonText('移除并删除云端')
          .setWarning()
          .onClick(() => {
            this.close();
            this.options.onDeleteCloud();
          })
      );
  }

  onClose() {
    this.contentEl.empty();
  }
}

class BatchRotateModal extends Modal {
  constructor(app, count, onPick, backupEnabled) {
    super(app);
    this.count = count;
    this.onPick = onPick;
    this.backupEnabled = backupEnabled !== false;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: tt('批量旋转当前笔记的图片') });
    contentEl.createEl('p', {
      text: tt(
        '将旋转这篇笔记里的 ' + this.count + ' 张 OSS 图片，并覆盖云端对象。' +
          (this.backupEnabled
            ? '覆盖前会把原图另存到 _originals/ 备份。'
            : '当前未开启「覆盖前备份原图」，覆盖后不可恢复。')
      ),
    });

    new Setting(contentEl)
      .addButton((b) => b.setButtonText('取消').onClick(() => this.close()))
      .addButton((b) =>
        b.setButtonText('↺ 全部左转 90°').onClick(() => {
          this.close();
          this.onPick(-90);
        })
      )
      .addButton((b) =>
        b.setButtonText('↻ 全部右转 90°').setCta().onClick(() => {
          this.close();
          this.onPick(90);
        })
      )
      .addButton((b) =>
        b.setButtonText('⟲ 全部 180°').onClick(() => {
          this.close();
          this.onPick(180);
        })
      );
  }

  onClose() {
    this.contentEl.empty();
  }
}

class OrphanModal extends Modal {
  constructor(app, orphans, totalObjects, onDelete) {
    super(app);
    this.orphans = orphans;
    this.totalObjects = totalObjects;
    this.onDelete = onDelete;
  }

  onOpen() {
    const { contentEl } = this;
    const totalSize = this.orphans.reduce((sum, o) => sum + (o.size || 0), 0);

    contentEl.createEl('h3', { text: tt('清理未被引用的云端对象') });
    contentEl.createEl('p', {
      text: tt(
        '桶里共 ' + this.totalObjects + ' 个对象，其中 ' + this.orphans.length +
          ' 个没有被任何 Markdown 笔记引用，合计 ' + (totalSize / 1024).toFixed(1) + ' KB。'
      ),
    });
    contentEl.createEl('p', {
      text: tt('只扫描了笔记里的 OSS 链接；_originals/ 备份目录已排除。取消勾选你不确定的对象，只删除选中的。'),
    });

    const listEl = contentEl.createDiv();
    listEl.style.maxHeight = '240px';
    listEl.style.overflow = 'auto';
    listEl.style.fontSize = '12px';
    listEl.style.border = '1px solid var(--background-modifier-border)';
    listEl.style.borderRadius = '6px';
    listEl.style.padding = '6px 10px';
    listEl.style.marginBottom = '10px';

    const selected = new Set(this.orphans.map((o) => o.key));
    const boxes = [];
    let deleteBtn = null;
    let selectBtn = null;

    const updateDeleteBtn = () => {
      if (!deleteBtn) return;
      const n = selected.size;
      deleteBtn.setButtonText(n ? '删除选中的 ' + n + ' 个对象' : '未选中任何对象');
      deleteBtn.setDisabled(n === 0);
      if (selectBtn) selectBtn.setButtonText(selected.size === this.orphans.length ? '全不选' : '全选');
    };

    for (const o of this.orphans) {
      const row = listEl.createEl('label');
      row.style.display = 'flex';
      row.style.alignItems = 'center';
      row.style.gap = '8px';
      row.style.padding = '3px 0';
      row.style.cursor = 'pointer';

      const cb = row.createEl('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.addEventListener('change', () => {
        if (cb.checked) selected.add(o.key);
        else selected.delete(o.key);
        updateDeleteBtn();
      });
      boxes.push(cb);

      const name = row.createEl('span');
      name.style.flex = '1';
      name.style.wordBreak = 'break-all';
      name.setText(o.key);
      const size = row.createEl('span');
      size.style.color = 'var(--text-muted)';
      size.setText((o.size / 1024).toFixed(1) + ' KB');
    }

    new Setting(contentEl)
      .addButton((b) => {
        selectBtn = b;
        b.setButtonText('全不选').onClick(() => {
          const allOn = selected.size === this.orphans.length;
          selected.clear();
          if (!allOn) this.orphans.forEach((o) => selected.add(o.key));
          boxes.forEach((cb) => (cb.checked = !allOn));
          updateDeleteBtn();
        });
      })
      .addButton((b) => b.setButtonText('取消').onClick(() => this.close()))
      .addButton((b) => {
        deleteBtn = b;
        b.setButtonText('删除选中的 ' + this.orphans.length + ' 个对象')
          .setWarning()
          .onClick(() => {
            const picked = this.orphans.filter((o) => selected.has(o.key));
            if (!picked.length) return;
            this.close();
            this.onDelete(picked);
          });
      });
  }

  onClose() {
    this.contentEl.empty();
  }
}

MultimediaAutoUploadPlugin.__test = {
  DEFAULT_SETTINGS: DEFAULT_SETTINGS,
  encodeRfc3986: encodeRfc3986,
  encodeS3Path: encodeS3Path,
  canonicalQueryString: canonicalQueryString,
  ossV4Build: ossV4Build,
  ossV4SignedUrl: ossV4SignedUrl,
  ossV4AuthHeaders: ossV4AuthHeaders,
  ossPresignPut: ossPresignPut,
  ossPresign: ossPresign,
  ossSignVersion: ossSignVersion,
  ossRegion: ossRegion,
  parseOssDateTime: parseOssDateTime,
  parseExpires: parseExpires,
  amzDateString: amzDateString,
  ossMultipartPartSize: ossMultipartPartSize,
  shouldUseOssMultipart: shouldUseOssMultipart,
  buildCompleteMultipartXml: buildCompleteMultipartXml,
  quoteEtag: quoteEtag,
  xmlEscapeText: xmlEscapeText,
  xmlEscapeContent: xmlEscapeContent,
  deriveMasterKey: deriveMasterKey,
  encryptSecrets: encryptSecrets,
  decryptSecrets: decryptSecrets,
  collectSecretPayload: collectSecretPayload,
  applySecretPayload: applySecretPayload,
  bytesToBase64: bytesToBase64,
  base64ToBytes: base64ToBytes,
  parseXhrHeaders: parseXhrHeaders,
  RotateImageModal: RotateImageModal,
  MultimediaSettingTab: MultimediaSettingTab,
  tt: tt,
  detectUiLanguage: detectUiLanguage,
  setUiLanguage: function (lang) {
    UI_LANG = lang;
  },
  isExpiringOssSignedUrl: function (url, windowMs) {
    if (!url) return false;
    if (url.indexOf('x-oss-signature=') === -1 && url.indexOf('OSSAccessKeyId=') === -1) return false;
    const exp = parseExpires(url);
    return !!exp && exp * 1000 - Date.now() <= windowMs;
  },
};

module.exports = MultimediaAutoUploadPlugin;
