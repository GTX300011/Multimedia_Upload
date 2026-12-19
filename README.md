# Multimedia Auto Upload

[English](README.md) | [简体中文](README.zh.md)

Upload audio, video, and images to a local [PicList](https://piclist.cn/) instance by pasting or dropping files into the editor, and insert the resulting cloud links into your note.

| File type | Inserted markup |
| --- | --- |
| Image | `![](https://example.com/a.png)` |
| Audio | `<audio controls src="https://example.com/a.mp3"></audio>` |
| Video | `<video controls width="100%" src="https://example.com/a.mp4"></video>` |

> **Not a replacement for Image Auto Upload.** This plugin adds audio and video support to the PicList workflow. When both plugins are enabled, images stay with [Image Auto Upload](https://github.com/renmu123/obsidian-image-auto-upload-plugin) and only audio/video files are uploaded here — no duplicate uploads.

> **Works on desktop and mobile.** The PicList backend needs `127.0.0.1` and is therefore desktop-only; the built-in S3 and Alibaba Cloud OSS backends work on mobile too.

## How it works with Image Auto Upload

This plugin is designed as a companion to [Image Auto Upload](https://github.com/renmu123/obsidian-image-auto-upload-plugin), not a competitor. Both plugins can be enabled at the same time:

- Default `imageMode = auto` (configurable in settings): on every paste/drop the plugin checks whether Image Auto Upload is enabled.
  - Enabled → this plugin handles **audio and video only**. It returns without calling `preventDefault()`, so the event continues to Image Auto Upload, which uploads the image as usual.
  - Not enabled → this plugin also handles images, so it works standalone.
- `always` — this plugin uploads images too. Do **not** enable Image Auto Upload in this mode, otherwise an image is uploaded twice.
- `never` — never touch images, only audio/video. This can never conflict with Image Auto Upload.

Both plugins use different ids (`obsidian-image-auto-upload-plugin` vs `multimedia-auto-upload`), so Obsidian loads them side by side.

> Mixed batches (for example one image plus one video dropped together) are passed through untouched, so a batch is never split between the two plugins.

## Features

- **Paste / drop interception** using the official `editor-paste` and `editor-drop` workspace events. `preventDefault()` stops Obsidian from saving the file to the attachment folder and from inserting a local `![[file]]` embed.
- **Placeholder based insertion.** A temporary `![Uploading...xxxx]()` marker is inserted immediately, then replaced by the final markup once the upload finishes. Moving the cursor, typing, or switching files during the upload cannot misplace the link, and multiple files keep their order.
- **Large file friendly.** Files are sent with Obsidian's `requestUrl` (Electron `net`, no CORS limits) as a hand-built `multipart/form-data` body in an `ArrayBuffer` — never through `fetch`.
- **Two upload paths.** Multipart first; if that fails and the file has a local path (files dropped from the file manager), PicList is asked to read the path directly with `{ "list": ["C:\\...\\a.mp4"] }`.
- **Built-in S3 upload.** AWS S3, Cloudflare R2, MinIO and Backblaze B2 work without PicList: the plugin signs requests with AWS Signature V4 itself. Choose permanent links for public buckets, or presigned links for private ones.
- **Built-in Alibaba Cloud OSS upload.** Native OSS signature V1, so links keep working on your custom domain and can stay valid for years.
- **Real upload progress and cancel.** Files are sent with `XMLHttpRequest` so the notice and status bar show a percentage, with a Cancel button to abort the current upload; if the bucket has no CORS rule, it silently falls back to `requestUrl`.
- **Multipart upload with resume.** Files above a configurable threshold (default 8 MB) are uploaded in parts on OSS; each part records its ETag and cancellation/failure keeps the upload ID and completed parts, so uploading the same file again (same name, size and modification time) resumes where it stopped. A command cleans up unfinished multipart uploads.
- **Interface language (i18n).** Choose Auto (follow Obsidian), Simplified Chinese or English; the dictionary covers settings, commands, menus, modals and notices.
- **Master password encryption.** Optionally encrypt the AccessKey ID / Secret stored in `data.json` with PBKDF2-SHA256 + AES-GCM. Obsidian asks for the password on startup; supports changing the password, locking now and removing encryption.
- **Upload existing local attachments.** Commands upload the local `![[file]]` / `![](...)` media embeds of the current note or the whole vault to OSS and replace them with cloud links (local files are kept).
- **Unique object names.** Uploads are stored as `20261214-164649-image-a1b2.png`, so pasting the same screenshot twice never overwrites the earlier one.
- **Right-click image menu and editor.** Right-click an image stored in your OSS bucket to rotate it (90° / 180° / 270° or ±5° fine-tuning), drag a rectangle to crop it (mouse and touch), and overwrite the cloud object. Crop aspect ratio can be locked (Free / 1:1 / 16:9 / 9:16), and undo/redo works with Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z (or Ctrl+Y). The menu also has copy cloud link, copy image, reset size, and remove (optionally deleting the cloud object too).
- **Right-click audio/video menu.** Copy cloud link, Save as… (download the file), Save to vault (store it under `media/` and insert `![[...]]`), or remove it (optionally deleting the cloud object).
- **Backup before overwrite (OSS).** Before a rotate, crop or batch rotate overwrites a cloud image, the current original is saved to `_originals/<key>` in the bucket (toggle, on by default; orphan cleanup skips that folder).
- **Pre-upload image processing (OSS).** Optional JPEG/WebP quality, maximum width, WebP conversion and EXIF/GPS stripping, applied to pasted/dropped files and to local attachment uploads.
- **Batch rotate and orphan cleanup.** Commands to rotate every image in the current note, and to list bucket objects that no Markdown note references so you can tick and delete them.
- **Vault-wide link refresh.** The command `刷新整个仓库即将过期的链接` re-signs every expired link or link expiring within 24 hours across the vault, replacing only the signed URLs.
- **Graceful failure.** If PicList is not running or the upload fails, a notice is shown and the file is saved locally using Obsidian's *Default location for new attachments* setting, with a `![[path]]` embed — the same behaviour as Obsidian itself.
- **Ctrl / Cmd + drop** skips the upload and saves the file locally.
- **Mixed file types** (for example an image plus a PDF) are left to Obsidian entirely, so unsupported files are never swallowed.
- **Settings tab** with the PicList endpoint, the image mode, and a connection test. Settings are stored in `data.json` and survive plugin updates.

## Supported formats

| Kind | Extensions |
| --- | --- |
| Image | `png` `jpg` `jpeg` `gif` `webp` `bmp` `svg` `avif` |
| Audio | `mp3` `wav` `m4a` `aac` `flac` `ogg` `opus` |
| Video | `mp4` `webm` `mov` `mkv` `m4v` `avi` |

Detection uses the file extension first, then the MIME type. To add a format, edit `IMAGE_EXTS`, `AUDIO_EXTS` or `VIDEO_EXTS` at the top of `main.js`.

## Requirements

Pick one upload backend in the settings.

**PicList (default)**

1. Install and run [PicList](https://piclist.cn/).
2. Configure at least one image host in PicList.
3. Make sure PicList's built-in server is running at `http://127.0.0.1:36677/upload`.

**S3-compatible storage (built in, no external app)**

- AWS S3, Cloudflare R2, MinIO or Backblaze B2.
- Credentials with object write permission for one bucket.
- Public links: enable public read on the bucket, or put a CDN in front and fill in the public URL prefix.
- Private links: the plugin inserts **presigned URLs** (AWS SigV4, valid for at most 7 days). Run the command `重新签发私有链接（当前笔记）` (refresh presigned links in the current note) to renew them.

**Alibaba Cloud OSS (native, built in)**

- Supports both signature versions: **V4 (OSS4-HMAC-SHA256, default)** and **V1 (HMAC-SHA1, legacy)**. V4 needs the bucket region (e.g. `cn-hongkong`; standard `*.aliyuncs.com` endpoints are auto-detected) and allows signed URLs up to 7 days. V1 does not sign the Host header, works on default and custom domains, and can use long expiry.
- Set the access URL to your custom domain (for example `https://cdn.example.com`), the bucket name, and a RAM AccessKey that can `PutObject`/`GetObject` on that bucket. Add `ListObjects` / `DeleteObject` for orphan cleanup and cloud deletes, plus multipart permissions (`InitiateMultipartUpload` / `UploadPart` / `CompleteMultipartUpload` / `AbortMultipartUpload` / `ListParts`) for large files.
- Private links are signed for **24 hours** by default (V4 up to 7 days / 168 hours; V1 can be longer). Two mechanisms keep them usable: the plugin **re-signs at render time** (so images/videos always display inside Obsidian) and a **background check every 30 minutes** re-signs links that expire within an hour in open notes, writing through the file layer with `vault.process` and skipping the note you are currently editing (so the cursor never jumps). You can also run `刷新整个仓库即将过期的链接` (refresh expiring links across the vault) or `重新签发私有链接（当前笔记）` manually. All signing steps only compute a local HMAC — no network requests, no traffic. Public read works too if the bucket allows anonymous GET.
- Large files use multipart upload by default above 8 MB (part size 8 MB, configurable). Each completed part and ETag is saved in `data.json` under `_multipart`; re-uploading the same file after cancel/failure resumes from uploaded parts. The `清理未完成的分片上传` command aborts remote upload IDs and clears saved checkpoints.
- Uploads show a real progress percentage via `XMLHttpRequest`; if CORS is not configured on the bucket it falls back to `requestUrl` without a progress bar.

## Installation

### Manual

1. Download `main.js` and `manifest.json` from the latest release.
2. Put both files in `<your vault>/.obsidian/plugins/multimedia-auto-upload/`.
3. Restart Obsidian, then enable **Multimedia Auto Upload** under *Settings → Community plugins*.

### BRAT

Install [BRAT](https://github.com/TfTHacker/obsidian42-brat), choose *Add Beta plugin*, and enter `GTX300011/Multimedia_Upload`.

### git clone

```bash
cd "<your vault>/.obsidian/plugins"
git clone https://github.com/GTX300011/Multimedia_Upload.git multimedia-auto-upload
```

## Usage

1. Paste a screenshot or drag a video/audio file into a note.
2. A marker `![Uploading...xxxx]()` appears where the file was inserted.
3. When the upload finishes, the marker is replaced by the Markdown image or the `<audio>` / `<video>` tag.

If the upload fails, you get a notice and the file is stored in the vault instead, exactly like Obsidian's default behaviour.

## Settings

Open *Settings → Community plugins → Multimedia Auto Upload*.

| Setting | Description |
| --- | --- |
| Upload provider | `PicList` (local service), `S3` or `Alibaba OSS` (both built into the plugin). |
| Interface language | `Auto` (follow Obsidian), `简体中文` or `English` (command names update after reloading the plugin). |
| Signature version (OSS) | `V4` (recommended, OSS4-HMAC-SHA256) or `V1` (legacy, HMAC-SHA1). |
| Region (OSS, V4) | E.g. `cn-hongkong`, `cn-hangzhou`; auto-detected for standard aliyuncs endpoints. |
| Multipart threshold (OSS) | MB, default 8; files at or above use multipart upload; 0 disables multipart. |
| Part size (OSS) | MB, default 8, range 1-512; increased automatically if more than 10000 parts are needed. |
| Master password encryption | Set / change / remove a master password; while enabled, AK/SK are AES-GCM encrypted in `data.json` and must be unlocked on startup. |
| PicList endpoint | Defaults to `http://127.0.0.1:36677/upload`. Changes apply immediately. |
| Access mode (S3) | `public` inserts permanent links; `presigned` inserts key-signed links for private buckets. |
| Presign expiry (S3) | 1–7 days, the SigV4 maximum. |
| Public URL prefix (S3) | For example `https://cdn.example.com` or `https://pub-xxxx.r2.dev`. |
| Endpoint / Region / Bucket | Standard S3 settings. R2 uses `auto` as region. |
| Access mode (OSS) | `private` uses OSS URL signature V1; `public` inserts plain links. |
| Signature expiry (OSS) | In hours, default 24. |
| Re-sign on render (OSS) | Signs each image/video/audio again when it is displayed, so notes keep working even with a stale signature. |
| Auto refresh open notes (OSS) | Every 30 minutes, re-signs links in open notes that expire within an hour, skipping the focused editor. Local check only. |
| Backup original before overwrite (OSS) | Saves the current cloud image to `_originals/<key>` before rotate/crop/batch rotate. On by default. |
| Compress before upload / quality / max width (OSS) | Compress JPEG/WebP and optionally scale down; GIF and SVG are untouched. |
| Convert to WebP / strip EXIF (OSS) | Re-encode uploads as WebP (extension updated too) and/or remove EXIF/GPS metadata. |
| Access URL (OSS) | Your custom domain (e.g. `https://cdn.example.com`) or the default bucket domain. |
| Bucket (OSS) | Still required even with a custom domain, because the signature covers `/bucket/key`. |
| Legacy base URL (OSS) | Optional. Enables the commands `替换旧图床链接（当前笔记）` and `替换整个仓库的旧图床链接`, which rewrite old links to the new domain. |
| Access Key ID / Secret Access Key | Stored as plain text in the plugin's `data.json` — use a scoped, minimal-permission key. |
| Object name prefix | Folder-like prefix for uploaded objects, default `obsidian`. |
| Path-style access (S3) | On for MinIO / R2 / B2, off for AWS virtual-host style. |
| Image mode | `auto` (coexist with Image Auto Upload), `always` (upload images here), `never` (audio/video only). |
| Test | Uploads a tiny test object to verify the endpoint, key and permissions. |
| Reset | Restores the default settings. |

> **Private buckets:** a browser or Electron webview cannot send credentials when loading `<img src>`, so a private bucket can only be exposed through signed URLs. S3/SigV4 signatures expire after at most 7 days; OSS V1 signatures can be valid for years. For permanently working links, either enable public read, put a CDN/gateway with a token in front of the bucket, or run the refresh command after the links expire.

## Privacy and network access

- This plugin collects no data. There is no telemetry, no analytics, and no ads.
- Network requests only go to the backend configured in the settings: your local PicList address (`127.0.0.1:36677`), your self-hosted S3/R2 endpoint, or your Alibaba Cloud OSS domain.
- Files are only read or uploaded when you paste/drop them or explicitly run a command (upload local attachments, refresh links, rewrite legacy links, cleanup, test connection). The vault is not scanned in the background.
- By default AccessKey ID / Secret are stored as plain text in `data.json`; enable the master password to encrypt them with PBKDF2-SHA256 + AES-GCM so only the ciphertext and an IV/salt are written to disk.

## Testing

The repository has a dependency-free Node test suite (`node --test`) that stubs the Obsidian module and loads `main.js` directly:

```bash
npm test
# or
node --test test/signing.test.js test/crypto.test.js test/multipart.test.js test/i18n.test.js test/crop.test.js test/ui-smoke.test.js
```

It covers OSS V4 signatures against Aliyun SDK test vectors, AES-GCM master-password encryption/locking, multipart upload and resume, crop aspect-ratio geometry and undo/redo, i18n dictionaries and settings-tab rendering.

## Implementation notes

- `editor-paste` / `editor-drop` are used instead of raw DOM listeners so the correct `Editor` instance is available and other plugins keep working.
- `requestUrl` does not accept a `FormData` object (only `string` or `ArrayBuffer`), so the multipart body is assembled manually with `TextEncoder` and `Uint8Array`.
- PicList's server parses uploads with `multer().any()`, so the form field name is irrelevant; `list` is used for maximum compatibility.
- `require('electron').webUtils.getPathForFile()` is used because `File.path` was removed in Electron 32.
- S3 requests are signed with AWS Signature V4 using `crypto.subtle` (SHA-256 + HMAC), so there is no dependency on Node's `crypto` module.

## Development and releasing

There is no build step. `main.js` is the complete, runnable CommonJS plugin source.

To publish a new version, the release tag **must exactly match** the `version` in `manifest.json` (no `v` prefix), otherwise Obsidian cannot find the release:

```bash
# 1. bump "version" in manifest.json and versions.json
git commit -am "release: 1.3.2"
git tag 1.3.2
git push && git push --tags
```

`.github/workflows/release.yml` then creates the GitHub release, attaches `main.js` and `manifest.json`, and signs them with a build provenance attestation.

## Acknowledgements

The event handling, placeholder replacement and `webUtils.getPathForFile` approach were inspired by [obsidian-image-auto-upload-plugin](https://github.com/renmu123/obsidian-image-auto-upload-plugin) (MIT).

## License

MIT
