import type { LucideIcon, LucideProps } from 'lucide-react';
import {
  Bot,
  Brain,
  Compass,
  Eye,
  File,
  FileCode,
  FileText,
  Folder,
  Globe,
  LayoutDashboard,
  List,
  MessageSquare,
  PencilLine,
  Search,
  Terminal,
  Workflow,
  Wrench,
  CircleHelp,
} from 'lucide-react';
import type { ToolCategory } from './tools.js';

export type ProcessIconKind =
  | 'thinking'
  | 'terminal'
  | 'bot'
  | 'eye'
  | 'workflow'
  | 'group'
  | 'read'
  | 'write'
  | 'edit'
  | 'search'
  | 'webSearch'
  | 'webFetch'
  | 'plan'
  | 'question'
  | 'tool'
  | 'planCard';

function wrap(Component: LucideIcon, defaultProps?: LucideProps) {
  return function Icon(props: LucideProps) {
    const { size = 16, strokeWidth = 1.8, ...rest } = props;
    return <Component size={size} strokeWidth={strokeWidth} {...defaultProps} {...rest} />;
  };
}

const GLYPHS: Record<ProcessIconKind, ReturnType<typeof wrap>> = {
  thinking: wrap(Brain),
  terminal: wrap(Terminal),
  bot: wrap(Bot),
  eye: wrap(Eye),
  workflow: wrap(Workflow),
  group: wrap(LayoutDashboard),
  read: wrap(FileText),
  write: wrap(FileCode),
  edit: wrap(PencilLine),
  search: wrap(Search),
  webSearch: wrap(Globe),
  webFetch: wrap(Compass),
  plan: wrap(List),
  planCard: wrap(List),
  question: wrap(CircleHelp),
  tool: wrap(Wrench),
};

export function glyphForCategory(category: ToolCategory): ProcessIconKind {
  switch (category) {
    case 'commands':
      return 'terminal';
    case 'read':
      return 'read';
    case 'write':
      return 'write';
    case 'edit':
      return 'edit';
    case 'search':
      return 'search';
    case 'webSearch':
      return 'webSearch';
    case 'webFetch':
      return 'webFetch';
    case 'subagents':
      return 'bot';
    case 'plan':
      return 'plan';
    case 'questions':
      return 'question';
    default:
      return 'tool';
  }
}

export function ProcessIcon({
  kind,
  size = 13,
  className,
}: {
  kind: ProcessIconKind;
  size?: number;
  className?: string;
}) {
  const Glyph = GLYPHS[kind];
  return <Glyph size={size} className={className} />;
}

export function MessageIcon({ className }: { className?: string }) {
  return <MessageSquare size={16} strokeWidth={1.8} className={className} />;
}

export function FileRefIcon({ dir, className }: { dir?: boolean; className?: string }) {
  const Glyph = dir ? Folder : File;
  return <Glyph size={16} strokeWidth={1.8} className={className} />;
}
