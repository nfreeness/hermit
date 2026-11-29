import type { ComponentType } from 'react';
import {
  BotIcon,
  BrainIcon,
  CompassIcon,
  EyeIcon,
  FileCodeIcon,
  FileTextIcon,
  GlobeIcon,
  LayoutDashboardIcon,
  ListIcon,
  PencilLineIcon,
  QuestionIcon,
  SearchIcon,
  TerminalIcon,
  ToolIcon,
  WorkflowIcon,
} from '../Icons';
import { glyphOf, type ProcessGlyph, type ProcessIconKind } from './processGlyph';

/** The one drawing per named glyph. */
const GLYPHS: Record<ProcessGlyph, ComponentType<{ size?: number; className?: string }>> = {
  thinking: BrainIcon,
  terminal: TerminalIcon,
  bot: BotIcon,
  eye: EyeIcon,
  workflow: WorkflowIcon,
  group: LayoutDashboardIcon,
  read: FileTextIcon,
  write: FileCodeIcon,
  edit: PencilLineIcon,
  search: SearchIcon,
  webSearch: GlobeIcon,
  webFetch: CompassIcon,
  plan: ListIcon,
  question: QuestionIcon,
  tool: ToolIcon,
};

/**
 * The glyph a process surface leads with — group header, tool row, reasoning
 * row, task row or plan card. Rows pass nothing and get 13px; the group header
 * is one step up at 14px, and card headers pass their own size. The glyph
 * itself is never chosen at the call site.
 */
export function ProcessIcon({
  kind,
  size = 13,
  className,
}: {
  kind: ProcessIconKind;
  size?: number;
  className?: string;
}) {
  const Glyph = GLYPHS[glyphOf(kind)];
  return <Glyph size={size} className={className} />;
}
