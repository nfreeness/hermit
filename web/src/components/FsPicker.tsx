import { useEffect, useRef, useState } from 'react';
import type { FsListing } from '@hermit/protocol';
import { api } from '../api';
import { ChevronRight, FolderIcon, XIcon } from './Icons';
import { Dialog } from './ui/Dialog';
import { Tip } from './ui/Tooltip';
import { t } from '@lingui/core/macro';

interface Props {
  open: boolean;
  onClose: () => void;
  onPick: (path: string) => void;
}

export function FsPicker({ open, onClose, onPick }: Props) {
  const [listing, setListing] = useState<FsListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [manual, setManual] = useState('');
  const pathRef = useRef<HTMLInputElement | null>(null);

  const load = async (target: string) => {
    setLoading(true);
    setError(null);
    try {
      const result = await api.fs(target || '~');
      setListing(result);
      setManual(result.path);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    void load('~');
  }, [open]);

  if (!open) return null;

  return (
    <Dialog label={t`添加项目`} className="modal" initialFocus={pathRef} onClose={onClose}>
      <div className="modal-head">
        <h2>{t`添加项目`}</h2>
        <Tip text={t`关闭`} side="bottom">
          <button className="btn-icon" onClick={onClose} aria-label={t`关闭`}>
            <XIcon size={18} />
          </button>
        </Tip>
      </div>

      <form
        className="path-bar"
        onSubmit={(event) => {
          event.preventDefault();
          void load(manual);
        }}
      >
        <input
          ref={pathRef}
          value={manual}
          onChange={(event) => setManual(event.target.value)}
          spellCheck={false}
          aria-label={t`路径`}
          placeholder="/Users/you/Projects/foo"
        />
        <button type="submit" className="btn-ghost">
          {t`前往`}
        </button>
      </form>

      {error && <div className="form-error">{error}</div>}

      <div className="dir-list hm-scroll-reserve">
        {loading && <div className="empty-hint">{t`加载中…`}</div>}
        {!loading && listing && (
          <>
            {listing.parent && (
              <button className="dir-row parent" onClick={() => void load(listing.parent!)}>
                <span className="dir-arrow">..</span>
                <span>{t`上一级`}</span>
              </button>
            )}
            {listing.entries.map((entry) => (
              <button
                key={entry.path}
                className="dir-row"
                onClick={() => void load(entry.path)}
                onDoubleClick={() => onPick(entry.path)}
              >
                <FolderIcon size={15} />
                <span className="dir-name">{entry.name}</span>
                {entry.isGitRepo && <span className="git-badge">git</span>}
                <ChevronRight size={14} />
              </button>
            ))}
            {listing.entries.length === 0 && <div className="empty-hint">{t`暂无子目录`}</div>}
          </>
        )}
      </div>

      <div className="modal-foot">
        <Tip text={listing?.path} side="top" wide>
          <div className="selected-path">{listing?.path || ''}</div>
        </Tip>
        <div className="modal-actions">
          <button className="btn-ghost" onClick={onClose}>
            {t`取消`}
          </button>
          <button className="btn-primary" disabled={!listing} onClick={() => listing && onPick(listing.path)}>
            {t`选择此目录`}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
