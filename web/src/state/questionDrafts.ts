import type { AnswerDraft } from '../utils/questions';

const KEY = 'hermit.questionDrafts.v1';
const TTL_MS = 24 * 60 * 60 * 1000;

export interface WizardDraft {
  requestId: string;
  /** 0..questions.length-1 is a question; questions.length is the review step. */
  currentIndex: number;
  answers: Record<number, AnswerDraft>;
  updatedAt: number;
}

type Store = Record<string, WizardDraft>;

const memory = new Map<string, WizardDraft>();

function readStore(): Store {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Store;
    if (!parsed || typeof parsed !== 'object') return {};
    const now = Date.now();
    for (const [id, draft] of Object.entries(parsed)) {
      if (!draft || typeof draft !== 'object') continue;
      if (now - (draft.updatedAt ?? 0) > TTL_MS) continue;
      memory.set(id, draft);
    }
    return parsed;
  } catch {
    return {};
  }
}

function writeStore(): void {
  try {
    const now = Date.now();
    const store: Store = {};
    for (const [id, draft] of memory) {
      if (now - draft.updatedAt <= TTL_MS) store[id] = draft;
    }
    sessionStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    /* best effort */
  }
}

export function loadQuestionDraft(requestId: string): WizardDraft {
  readStore();
  return (
    memory.get(requestId) ?? {
      requestId,
      currentIndex: 0,
      answers: {},
      updatedAt: Date.now(),
    }
  );
}

export function saveQuestionDraft(draft: WizardDraft): void {
  memory.set(draft.requestId, { ...draft, updatedAt: Date.now() });
  writeStore();
}

export function clearQuestionDraft(requestId: string): void {
  memory.delete(requestId);
  writeStore();
}
