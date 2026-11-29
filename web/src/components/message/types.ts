import type { Block, Item } from '@hermit/protocol';

/** Image/file preview callbacks threaded from the app to every message row. */
export interface MessagePreviewHandlers {
  onPreviewImage?: (sources: string[], index: number, name?: string) => void;
  onPreviewFile?: (path: string) => void;
}

export type AssistantItem = Extract<Item, { kind: 'assistant' }>;
export type ToolBlockData = Extract<Block, { kind: 'tool' }>;
export type ThinkingBlockData = Extract<Block, { kind: 'thinking' }>;
