import type { LucideIcon, LucideProps } from 'lucide-react';
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  Bell,
  Binary,
  Bot,
  Brain,
  CalendarDays,
  ChartColumn,
  ChartLine,
  Check,
  CircleDollarSign,
  CircleHelp,
  ChevronDown as ChevronDownGlyph,
  ChevronLeft,
  ChevronRight as ChevronRightGlyph,
  ChevronUp,
  ChevronsDownUp as ChevronsDownUpGlyph,
  ChevronsUpDown as ChevronsUpDownGlyph,
  ClipboardList,
  Clock,
  CodeXml,
  Columns2,
  Compass,
  Copy,
  CornerDownLeft,
  Download,
  ExternalLink,
  Eye,
  File,
  FileCode,
  FileDiff,
  FileSearch,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Folders,
  GitBranch,
  Globe,
  GripVertical,
  Hand,
  Image,
  Info,
  Keyboard,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  List,
  LoaderCircle,
  Lock,
  Map as MapIcon,
  Maximize,
  Menu,
  MessageSquare,
  MessageSquareText,
  MessagesSquare,
  Minimize,
  MonitorSmartphone,
  MoreHorizontal,
  Package,
  Palette,
  PanelLeft,
  PanelRight,
  Paperclip,
  Pause,
  Pencil,
  PencilLine,
  Pin,
  PinOff,
  Play,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Rows2,
  ScrollText,
  Search,
  Settings,
  Shield,
  ShieldExclamationPoint,
  SlidersHorizontal,
  Sparkles,
  Split,
  Square,
  SquareActivity,
  SquarePen,
  SquareTerminal,
  Target,
  Terminal,
  Trash2,
  TriangleAlert,
  Workflow,
  Wrench,
  WrapText,
  X,
  Zap,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

type Props = LucideProps & { size?: number };

function wrap(Component: LucideIcon, defaultProps?: LucideProps) {
  return function Icon(props: Props) {
    const { size = 16, strokeWidth = 1.8, ...rest } = props;
    return <Component size={size} strokeWidth={strokeWidth} {...defaultProps} {...rest} />;
  };
}

export const PlusIcon = wrap(Plus);
export const ZapIcon = wrap(Zap);
export const HandIcon = wrap(Hand);
export const CodeXmlIcon = wrap(CodeXml);
export const WarningIcon = wrap(TriangleAlert);
export const SearchIcon = wrap(Search);
export const ChevronLeftIcon = wrap(ChevronLeft);
export const ChevronRight = wrap(ChevronRightGlyph);
export const ChevronDown = wrap(ChevronDownGlyph);
export const ChevronUpIcon = wrap(ChevronUp);
export const FolderIcon = wrap(Folder);
export const FolderOpenIcon = wrap(FolderOpen);
export const ArrowUpIcon = wrap(ArrowUp);
export const ArrowUpDownIcon = wrap(ArrowUpDown);
export const ArrowUpRightIcon = wrap(ArrowUpRight);
export const SlidersHorizontalIcon = wrap(SlidersHorizontal);
export const FolderInputIcon = wrap(FolderInput);
export const ArrowDownIcon = wrap(ArrowDown);
export const XIcon = wrap(X);
export const SparkIcon = wrap(Sparkles);
export const PuzzleIcon = wrap(Puzzle);
export const ScrollTextIcon = wrap(ScrollText);
export const ToolIcon = wrap(Wrench);
export const WorkflowIcon = wrap(Workflow);
export const BrainIcon = wrap(Brain);
export const BinaryIcon = wrap(Binary);
export const TrashIcon = wrap(Trash2);
export const CheckIcon = wrap(Check);
export const GripVerticalIcon = wrap(GripVertical);
export const QuestionIcon = wrap(CircleHelp);
export const EllipsisIcon = wrap(MoreHorizontal);
export const MenuIcon = wrap(Menu);
export const PinIcon = wrap(Pin);
export const PinOffIcon = wrap(PinOff);
export const ArchiveIcon = wrap(Archive);
export const ArchiveRestoreIcon = wrap(ArchiveRestore);
export const PencilIcon = wrap(Pencil);
export const PencilLineIcon = wrap(PencilLine);
export const CopyIcon = wrap(Copy);
export const PanelRightIcon = wrap(PanelRight);
export const TerminalIcon = wrap(Terminal);
export const MonitorSmartphoneIcon = wrap(MonitorSmartphone);
export const GlobeIcon = wrap(Globe);
export const FileIcon = wrap(File);
export const FileTextIcon = wrap(FileText);
export const FileCodeIcon = wrap(FileCode);
export const FileDiffIcon = wrap(FileDiff);
export const GitBranchIcon = wrap(GitBranch);
export const SplitIcon = wrap(Split);
export const Columns2Icon = wrap(Columns2);
export const Rows2Icon = wrap(Rows2);
export const WrapTextIcon = wrap(WrapText);
export const SideChatIcon = wrap(MessagesSquare);
export const DollarIcon = wrap(CircleDollarSign);
export const EyeIcon = wrap(Eye);
export const MessageIcon = wrap(MessageSquare);
export const MessageSquareTextIcon = wrap(MessageSquareText);
export const RefreshIcon = wrap(RefreshCw);
export const ArrowLeftIcon = wrap(ArrowLeft);
export const ExternalIcon = wrap(ExternalLink);
export const ListIcon = wrap(List);
export const MaximizeIcon = wrap(Maximize);
export const MinimizeIcon = wrap(Minimize);
export const ImageIcon = wrap(Image);
export const PaperclipIcon = wrap(Paperclip);
export const TargetIcon = wrap(Target);
export const PlanIcon = wrap(MapIcon);
export const LockIcon = wrap(Lock);
/** The plan indicator and "+" row use `ClipboardList`, not a map glyph. */
export const ClipboardListIcon = wrap(ClipboardList);
export const PauseIcon = wrap(Pause);
export const PlayIcon = wrap(Play);
export const CostIcon = wrap(ChartColumn);
export const ChartColumnIcon = wrap(ChartColumn);
export const ChartLineIcon = wrap(ChartLine);
export const CalendarIcon = wrap(CalendarDays);
export const ClockIcon = wrap(Clock);
export const CompassIcon = wrap(Compass);
export const LayoutGridIcon = wrap(LayoutGrid);
export const SettingsIcon = wrap(Settings);
export const ChevronsUpDown = wrap(ChevronsUpDownGlyph);
export const ChevronsDownUp = wrap(ChevronsDownUpGlyph);
export const PanelLeftIcon = wrap(PanelLeft);
export const FileSearchIcon = wrap(FileSearch);
export const ZoomInIcon = wrap(ZoomIn);
export const ZoomOutIcon = wrap(ZoomOut);
export const RotateCcwIcon = wrap(RotateCcw);
export const CornerDownLeftIcon = wrap(CornerDownLeft);
export const DownloadIcon = wrap(Download);
export const PaletteIcon = wrap(Palette);
export const InfoIcon = wrap(Info);
export const FolderPlusIcon = wrap(FolderPlus);
export const FoldersIcon = wrap(Folders);
export const ShieldIcon = wrap(Shield);
export const ShieldExclamationPointIcon = wrap(ShieldExclamationPoint);
export const BellIcon = wrap(Bell);
export const KeyboardIcon = wrap(Keyboard);
export const SquarePenIcon = wrap(SquarePen);
export const SquareIcon = wrap(Square);
export const SquareActivityIcon = wrap(SquareActivity);
export const SquareTerminalIcon = wrap(SquareTerminal);
export const BotIcon = wrap(Bot);
export const LayoutDashboardIcon = wrap(LayoutDashboard);
export const PackageIcon = wrap(Package);
export const LayersIcon = wrap(Layers);
export const LoaderCircleIcon = wrap(LoaderCircle);
