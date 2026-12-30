import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { FileContent } from '@hermit/protocol';
import { api, ApiError } from '../../api';
import { serverAssetUrl } from '../../serverBase';
import { copyTextToClipboard } from '../../utils/clipboard';
import { languageFromPath } from '../../utils/highlight';
import type { CodeLine } from '../../utils/tool-code';
import { useOverlayBack } from '../../utils/overlayBack';
import { CodeBlock } from '../ui/CodeBlock';
import { CopyIcon, ExternalIcon, FileSearchIcon, XIcon } from '../Icons';
import { Markdown } from '../Markdown';
import { Tip } from '../ui/Tooltip';
import type { ToastNotify } from '../ui/Toast';
import { t } from '@lingui/core/macro';

export interface FileTarget {
  cwd: string;
  path: string;
  /** 1-based line a prose reference pointed at; scrolled to and highlighted. */
  line?: number;
}

interface Props {
  target: FileTarget | null;
  onClose: () => void;
  onOpenImage?: (url: string, name: string) => void;
  onOpenInRightBar?: (path: string) => void;
  onToast?: ToastNotify;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return t`文件不在项目范围内`;
    if (error.status === 404) return t`文件不存在`;
    if (error.status === 413) return t`文件过大，无法预览`;
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function language(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    ts: 'TypeScript',
    tsx: 'TypeScript React',
    js: 'JavaScript',
    jsx: 'JavaScript React',
    json: 'JSON',
    css: 'CSS',
    html: 'HTML',
    md: 'Markdown',
    py: 'Python',
    rs: 'Rust',
    go: 'Go',
    sh: 'Shell',
    yml: 'YAML',
    yaml: 'YAML',
  };
  return map[ext] ?? ext.toUpperCase();
}

export function FilePreviewOverlay({ target, onClose, onOpenImage, onOpenInRightBar, onToast }: Props) {
  const [file, setFile] = useState<FileContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // The phone's back gesture closes the preview, not the conversation behind.
  useOverlayBack(Boolean(target), onClose);

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setFile(null);
    setError(null);
    setLoading(true);
    void api
      .readFile(target.cwd, target.path)
      .then((value) => {
        if (!cancelled) setFile(value);
      })
      .catch((reason) => {
        if (!cancelled) setError(errorMessage(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [target]);

  useEffect(() => {
    if (!target) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener('keydown', onKey);
    };
  }, [target, onClose]);

  const lineNumbers = useMemo(() => {
    if (!file?.content || file.kind !== 'text') return '';
    const count = file.content.split('\n').length;
    return Array.from({ length: count }, (_, index) => index + 1).join('\n');
  }, [file]);

  const rows = useMemo<CodeLine[]>(
    () =>
      file?.kind === 'text' ? (file.content ?? '').split('\n').map((text, index) => ({ number: index + 1, text })) : [],
    [file],
  );
  const line = target?.line;
  const highlight = file?.kind === 'text' && line && line >= 1 && line <= rows.length ? line : undefined;
  // Row-per-line rendering costs more than the colors are worth on a file this
  // big, and the 1MB cap already limits what a reader can see.
  const huge = rows.length > 20_000;

  if (!target) return null;

  // The right sidebar only browses the project, so offering it for an
  // out-of-project preview would just bounce the user into an error state.
  const outsideProject =
    target.path.startsWith('/') || target.path.startsWith('~') || target.path.split('/').includes('..');

  const copyPath = async () => {
    const ok = await copyTextToClipboard(target.path);
    onToast?.(ok ? t`路径已复制` : t`复制失败`, ok ? undefined : { tone: 'error' });
  };

  return createPortal(
    <div
      className="file-preview-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t`文件预览`}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="file-preview">
        <header className="file-preview-head">
          <span className="file-preview-icon">
            <FileSearchIcon size={15} />
          </span>
          <Tip text={target.path} side="top" wide>
            <span className="file-preview-path">
              <bdi dir="ltr">{target.path}</bdi>
            </span>
          </Tip>
          {file && <span className="file-preview-meta">{language(file.path)}</span>}
          <div className="file-preview-actions">
            <Tip text={t`复制路径`} side="bottom">
              <button onClick={() => void copyPath()} aria-label={t`复制路径`}>
                <CopyIcon size={14} />
              </button>
            </Tip>
            {onOpenInRightBar && !outsideProject && (
              <Tip text={t`在辅助侧栏打开`} side="bottom">
                <button
                  onClick={() => {
                    onOpenInRightBar(target.path);
                    onClose();
                  }}
                  aria-label={t`在辅助侧栏打开`}
                >
                  <ExternalIcon size={14} />
                </button>
              </Tip>
            )}
            <Tip text={t`关闭`} side="bottom">
              <button onClick={onClose} aria-label={t`关闭文件预览`}>
                <XIcon size={16} />
              </button>
            </Tip>
          </div>
        </header>

        <div className="file-preview-body hm-scroll-reserve">
          {loading && <div className="file-preview-state">{t`加载中…`}</div>}
          {error && <div className="file-preview-state error">{error}</div>}
          {file?.kind === 'image' &&
            (file.url ? (
              <div className="file-preview-image">
                <button onClick={() => onOpenImage?.(serverAssetUrl(file.url!), file.name)} aria-label={t`放大图片`}>
                  <img src={serverAssetUrl(file.url!)} alt={file.name} />
                </button>
                <button
                  className="btn-primary small"
                  onClick={() => onOpenImage?.(serverAssetUrl(file.url!), file.name)}
                >
                  {t`查看大图`}
                </button>
              </div>
            ) : (
              // The server omits the URL when the image exceeds its preview
              // limit; opening a partial picture here would offer a broken copy.
              <div className="file-preview-state">{t`文件过大，无法预览`}</div>
            ))}
          {file?.kind === 'markdown' && (
            <div className="file-preview-markdown">
              <Markdown text={file.content ?? ''} />
              {file.truncated && <div className="file-preview-truncated">{t`内容过大，只显示前 1 MB`}</div>}
            </div>
          )}
          {file?.kind === 'text' && !huge && (
            <>
              <CodeBlock
                className="code-block-file"
                lines={rows}
                lang={languageFromPath(file.path)}
                highlightLine={highlight}
              />
              {file.truncated && <div className="file-preview-truncated">{t`内容过大，只显示前 1 MB`}</div>}
            </>
          )}
          {file?.kind === 'text' && huge && (
            <div className="file-preview-code">
              <pre className="line-numbers" aria-hidden>
                {lineNumbers}
              </pre>
              <pre className="code-content">{file.content}</pre>
              {file.truncated && <div className="file-preview-truncated">{t`内容过大，只显示前 1 MB`}</div>}
            </div>
          )}
          {file?.kind === 'binary' && (
            <div className="file-preview-state">{t`无法预览二进制文件（${(file.size / 1024).toFixed(1)} KB）`}</div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
