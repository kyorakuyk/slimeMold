/**
 * 运行环境适配层：
 * - Tauri 桌面端：HTTP 走 plugin-http（Rust 侧转发，规避 CORS 且不暴露密钥于渲染层网络栈）
 * - 浏览器预览：退化为 window.fetch（用于开发调试，本地 Ollama 等同源可用场景）
 */
import i18n from '../i18n';

export const isTauri =
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const UNCLASSIFIED_FOLDER = '未归类';

/**
 * 平台层轻量日志：直接走 console，不反向依赖 store（避免 env→store 循环）。
 * 用于降级/权限外的非致命提示；需要进 TerminalLog 面板的日志请走
 * useWorkflowStore.getState().addLog。
 */
function log(level: 'info' | 'warn' | 'error', message: string): void {
  if (level === 'error') console.error(`[env] ${message}`);
  else if (level === 'warn') console.warn(`[env] ${message}`);
  else console.info(`[env] ${message}`);
}

export async function httpFetch(
  url: string,
  init?: RequestInit,
  streaming = false,
): Promise<Response> {
  if (isTauri) {
    const mod = await import('@tauri-apps/plugin-http');
    // Only opt in model streams. The pinned Rust plugin makes late aborts
    // idempotent and wakes pending body reads even if no more tokens arrive.
    const { signal, ...restInit } = init ?? {};
    const tauriInit = streaming && signal ? { ...restInit, signal } : restInit;
    const response = await mod.fetch(url, tauriInit as never).catch((e: unknown) => {
      if (streaming) signal?.throwIfAborted();
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`HTTP 请求失败（plugin-http）：${msg}`);
    });
    // Abort can race the handoff between fetch_send and registering the
    // plugin body listener. Close the newly returned response in that gap.
    if (streaming && signal?.aborted) {
      await response.body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
    }
    return response;
  }
  return window.fetch(url, init);
}

/** 简易本地 KV 存储（插件 ctx.storage 底层实现） */
export function scopedStorage(scope: string) {
  const prefix = `sm:${scope}:`;
  return {
    async get(key: string): Promise<string | null> {
      return localStorage.getItem(prefix + key);
    },
    async set(key: string, value: string): Promise<void> {
      localStorage.setItem(prefix + key, value);
    },
  };
}

/** 浏览器副本下载：把文本通过 a 标签下载到本机 */
export function downloadBlob(name: string, content: string, mime = 'text/plain') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * 选择文件夹对话框（Tauri 桌面端）。浏览器环境返回 null。
 * 使用 Tauri v2 官方 @tauri-apps/plugin-dialog（不依赖 __TAURI__ 全局对象）。
 */
export async function openDirDialog(): Promise<string | null> {
  if (!isTauri) return null;
  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      directory: true,
      multiple: false,
      title: i18n.t('dialog.workspaceFolderTitle'),
    });
    return Array.isArray(selected) ? selected[0] ?? null : selected;
  } catch {
    return null;
  }
}

/**
 * 游离工作流的默认存放位置：未指定时使用。
 * 桌面端优先用文档目录；精简 Linux 桌面可能没有 XDG_DOCUMENTS_DIR，
 * 此时改用用户主目录。只有浏览器能用相对逻辑名，不能将它交给原生文件 API。
 */
export async function defaultStandaloneDir(): Promise<string> {
  const relative = `SlimeMold/${UNCLASSIFIED_FOLDER}`;
  if (!isTauri) return relative;
  const { documentDir, homeDir } = await import('@tauri-apps/api/path');
  const docs = await documentDir().catch(() => null);
  const base = docs || await homeDir();
  if (!base) throw new Error('Tauri returned no document or home directory');
  return `${base.replace(/\\/g, '/').replace(/\/+$/, '')}/${relative}`;
}

/**
 * 打开项目时只弹出一次项目根目录选择器。
 * 旧版 .smproj 仍可通过最近项目路径打开，避免一次点击连续激活两个原生对话框。
 * 返回项目根路径；取消返回 null。
 */
export async function pickProjectFile(): Promise<string | null> {
  if (!isTauri) return null;
  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      directory: true,
      multiple: false,
      title: i18n.t('dialog.projectFolderTitle'),
    });
    return Array.isArray(selected) ? selected[0] ?? null : selected;
  } catch {
    return null;
  }
}

/**
 * 确认对话框（Tauri 桌面端走 plugin-dialog 的 confirm，浏览器退化 window.confirm）。
 * 不要在 Tauri 下直接调 window.confirm：WebView 会拦截原生 JS dialog 并尝试调
 * dialog.confirm 命令，未授权时抛 UnhandledRejection（需 capabilities 含 dialog:allow-confirm）。
 */
export async function confirmDialog(message: string): Promise<boolean> {
  if (isTauri) {
    try {
      const { confirm } = await import('@tauri-apps/plugin-dialog');
      return await confirm(message, { kind: 'warning' });
    } catch (e) {
      log('warn', i18n.t('log.platform.confirmFallback', {
        message: e instanceof Error ? e.message : String(e),
      }));
      return window.confirm(message);
    }
  }
  return window.confirm(message);
}

/**
 * 提示对话框（Tauri 桌面端走 plugin-dialog 的 message，浏览器退化 window.alert）。
 * 与 confirmDialog 同因：Tauri WebView 下不要直接调 window.alert/confirm，
 * 否则原生 JS dialog 被拦截后尝试调 dialog.* 命令，未授权即 UnhandledRejection。
 */
export async function alertDialog(message: string): Promise<void> {
  if (isTauri) {
    try {
      const { message: msg } = await import('@tauri-apps/plugin-dialog');
      await msg(message, { kind: 'info' });
      return;
    } catch (e) {
      log('warn', i18n.t('log.platform.messageFallback', {
        message: e instanceof Error ? e.message : String(e),
      }));
    }
  }
  window.alert(message);
}

/**
 * 新建项目时选择保存位置：选一个目录作为项目根。
 * Tauri 下可创建目录；浏览器返回 null（走 localStorage 草稿）。
 * 使用 Tauri v2 官方 @tauri-apps/plugin-dialog（不依赖 __TAURI__ 全局对象）。
 */
export async function showSaveDirDialog(defaultName: string): Promise<string | null> {
  if (!isTauri) return null;
  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      directory: true,
      multiple: false,
      canCreateDirectories: true,
      defaultPath: defaultName,
      title: i18n.t('dialog.projectSaveLocationTitle'),
    });
    return Array.isArray(selected) ? selected[0] ?? null : selected;
  } catch {
    return null;
  }
}

/* ----------------------------- 项目级文件读写（#8 记忆/技能落盘） ----------------------------- */

/** 把相对路径按 / 规范化（兼容 Windows 反斜杠） */
export function normalizeRelPath(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** 计算项目内绝对路径（Tauri 下 root 为磁盘根）；浏览器返回 null（无磁盘路径） */
export function projectFilePath(root: string | null, rel: string): string | null {
  if (!root) return null;
  return `${root.replace(/[/\\]$/, '')}/${normalizeRelPath(rel)}`;
}

/**
 * 写项目内文本文件。
 * - Tauri：root 为磁盘根，自动建父目录后 writeTextFile（动态 import plugin-fs，避免非桌面环境硬依赖）。
 * - 浏览器：退化为 localStorage（key = sm:proj:<rel>），并存一份用 downloadBlob 触发下载，方便用户留存。
 * 失败（如 Tauri fs 权限不足）抛出，由调用方决定降级策略。
 */
export async function writeProjectText(
  root: string | null | undefined,
  rel: string,
  text: string,
  opts: { downloadOnWeb?: boolean } = {},
): Promise<void> {
  const relNorm = normalizeRelPath(rel);
  if (isTauri && root) {
    try {
      const abs = projectFilePath(root, relNorm)!;
      const fs = await import('@tauri-apps/plugin-fs');
      await fs.mkdir(dirOf(abs), { recursive: true });
      await fs.writeTextFile(abs, text);
    } catch (e) {
      // 项目目录若不在 capabilities fs scope 内（如位于非 $HOME/$DOCUMENT/$APPDATA 盘符），
      // 降级为不落盘并记 warn，避免上层未捕获 Promise rejection 导致应用崩溃。
      log('warn', i18n.t('log.platform.projectWriteSkipped', {
        path: relNorm,
        message: e instanceof Error ? e.message : String(e),
      }));
    }
    return;
  }
  // 浏览器退化：localStorage 草稿
  localStorage.setItem(`sm:proj:${relNorm}`, text);
  if (opts.downloadOnWeb) downloadBlob(relNorm.split('/').pop() ?? relNorm, text);
}

/** 读项目内文本文件；不存在返回 null */
export async function readProjectText(root: string | null | undefined, rel: string): Promise<string | null> {
  const relNorm = normalizeRelPath(rel);
  if (isTauri && root) {
    try {
      const abs = projectFilePath(root, relNorm)!;
      const fs = await import('@tauri-apps/plugin-fs');
      if (!(await fs.exists(abs))) return null;
      return await fs.readTextFile(abs);
    } catch (e) {
      // 同上：权限/IO 异常降级为「无文件」，不向上抛出
      log('warn', i18n.t('log.platform.projectReadSkipped', {
        path: relNorm,
        message: e instanceof Error ? e.message : String(e),
      }));
      return null;
    }
  }
  return localStorage.getItem(`sm:proj:${relNorm}`);
}

/**
 * 追加项目内文本文件（memory.md 场景）：读旧内容 → 拼接 → 回写。
 * 浏览器端用 localStorage 累积。
 */
export async function appendProjectText(
  root: string | null | undefined,
  rel: string,
  text: string,
): Promise<void> {
  const prev = (await readProjectText(root, rel)) ?? '';
  const next = prev ? `${prev}\n${text}` : text;
  await writeProjectText(root, rel, next);
}

/** 取路径的父目录（不含末尾分隔符） */
function dirOf(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i <= 0 ? '.' : p.slice(0, i);
}
