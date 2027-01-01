/**
 * The files tab: browse the active project, filter the current directory, and
 * preview a file (markdown, image, or code with an optional target line).
 */

import { useEffect, useMemo, useState } from 'react';
import type { FileContent, FileListing } from '@hermit/protocol';
import { api } from '../../api';
import { serverAssetUrl } from '../../serverBase';
import { languageFromPath } from '../../utils/highlight';
import type { CodeLine } from '../../utils/tool-code';
import { CodeBlock } from '../ui/CodeBlock';
import { ArrowLeftIcon, ChevronRight, FileIcon, FolderIcon, FoldersIcon, RefreshIcon, SearchIcon } from '../Icons';
import { Markdown } from '../Markdown';
import { Tip } from '../ui/Tooltip';
import { t } from '@lingui/core/macro';

function formatBytes(value: number | undefined): string {
  if (!value) return '';
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)}MB`;
  if (value >= 1024) return `${Math.round(value / 1024)}KB`;
  return `${value}B`;
}

/**
 * One code surface with the transcript: the shared {@link CodeBlock} colors the
 * file with the same grammars and theme as tool rows, and reveals the line a
 * transcript link named. Above 20000 lines the file stays one `<pre>`: tens of
 * thousands of rows cost more than the colors are worth.
 */
function CodePreview({ path, content, line }: { path: string; content: string; line?: number }) {
  const rows = useMemo<CodeLine[]>(
    () => content.split('\n').map((text, index) => ({ number: index + 1, text })),
    [content],
  );
  if (rows.length > 20_000) return <pre className="file-code">{content}</pre>;
  const highlight = line && line >= 1 && line <= rows.length ? line : undefined;
  return <CodeBlock className="code-block-file" lines={rows} lang={languageFromPath(path)} highlightLine={highlight} />;
}

export function FilesTab({
  cwd,
  tab,
  onUpdate,
}: {
  cwd: string | null;
  tab: { filePath?: string; line?: number };
  onUpdate: (patch: { filePath?: string; line?: number }) => void;
}) {
  const [dir, setDir] = useState('.');
  const [listing, setListing] = useState<FileListing | null>(null);
  const [file, setFile] = useState<FileContent | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const loadDir = async (target: string) => {
    if (!cwd) return;
    setLoading(true);
    setError(null);
    try {
      const result = await api.files(cwd, target);
      setListing(result);
      setDir(result.path);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const openFile = async (target: string, line?: number) => {
    if (!cwd) return;
    setLoading(true);
    setError(null);
    try {
      const result = await api.readFile(cwd, target);
      setFile(result);
      onUpdate({ filePath: result.path, line });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setFile(null);
    setListing(null);
    setQuery('');
    onUpdate({ filePath: undefined });
    if (cwd) void loadDir('.');
  }, [cwd]);

  useEffect(() => {
    if (!cwd || !tab.filePath || file?.path === tab.filePath) return;
    void openFile(tab.filePath, tab.line);
  }, [tab.filePath, tab.line, cwd, file?.path]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!listing) return [];
    if (!q) return listing.entries;
    return listing.entries.filter((entry) => entry.name.toLowerCase().includes(q));
  }, [listing, query]);

  if (!cwd) {
    return (
      <div className="rsb-placeholder">
        <FoldersIcon size={22} />
        <span>{t`先选择一个项目`}</span>
      </div>
    );
  }

  if (file) {
    return (
      <div className="rsb-pane files-pane">
        <div className="file-preview-head">
          <button
            className="btn-icon"
            onClick={() => {
              setFile(null);
              onUpdate({ filePath: undefined, line: undefined });
            }}
            aria-label={t`返回文件列表`}
          >
            <ArrowLeftIcon size={16} />
          </button>
          <Tip text={file.path} side="top" wide>
            <span className="file-preview-name">{file.name}</span>
          </Tip>
          <span className="file-preview-size">{formatBytes(file.size)}</span>
        </div>
        {file.truncated && file.kind !== 'image' && <div className="file-note">{t`文件超过 1 MB，只显示前 1 MB`}</div>}
        <div className="file-view hm-scroll-reserve">
          {file.kind === 'markdown' ? (
            <div className="file-markdown">
              <Markdown text={file.content ?? ''} />
            </div>
          ) : file.kind === 'image' ? (
            file.url ? (
              <img className="file-image" src={serverAssetUrl(file.url)} alt={file.name} />
            ) : (
              <div className="rsb-placeholder">
                <FileIcon size={22} />
                <span>{t`文件过大，无法预览`}</span>
              </div>
            )
          ) : file.kind === 'binary' ? (
            <div className="rsb-placeholder">
              <FileIcon size={22} />
              <span>{t`二进制文件，暂不支持预览`}</span>
            </div>
          ) : (
            <CodePreview path={file.path} content={file.content ?? ''} line={tab.line} />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="rsb-pane files-pane">
      <div className="files-toolbar">
        <Tip text={t`上一级`}>
          <button
            className="btn-icon"
            disabled={!listing || listing.parent === null}
            onClick={() => listing?.parent && void loadDir(listing.parent)}
            aria-label={t`上一级`}
          >
            <ArrowLeftIcon size={14} />
          </button>
        </Tip>
        <Tip text={dir} side="top" wide>
          <span className="files-path">{dir === '.' ? t`项目根目录` : dir}</span>
        </Tip>
        <Tip text={t`刷新`}>
          <button className="btn-icon" onClick={() => void loadDir(dir)} aria-label={t`刷新`}>
            <RefreshIcon size={14} />
          </button>
        </Tip>
      </div>
      <div className="files-search">
        <SearchIcon size={14} />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t`过滤当前目录`}
          spellCheck={false}
        />
      </div>
      {error && <div className="rsb-error">{error}</div>}
      <div className="file-list hm-scroll-reserve">
        {loading && !listing && (
          <div className="rsb-placeholder">
            <span className="spinner dark" />
          </div>
        )}
        {filtered.map((entry) => (
          <button
            key={entry.path}
            className={`file-row file-${entry.type}`}
            onClick={() => {
              if (entry.type === 'dir') void loadDir(entry.path);
              else void openFile(entry.path);
            }}
          >
            {entry.type === 'dir' ? <FolderIcon size={14} /> : <FileIcon size={14} />}
            <span className="file-name">{entry.name}</span>
            {entry.type !== 'dir' && <span className="file-size">{formatBytes(entry.size)}</span>}
            {entry.type === 'dir' && <ChevronRight size={14} />}
          </button>
        ))}
        {!loading && listing && filtered.length === 0 && <div className="empty-hint">{t`这个目录是空的`}</div>}
      </div>
    </div>
  );
}
