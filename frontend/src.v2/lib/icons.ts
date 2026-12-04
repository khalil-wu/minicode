/**
 * icons.ts — single entry point for semantic icons.
 *
 * Rules (enforced by scripts/check-ui-debt.mjs):
 *   1. Semantic UI icons use the desktop reference artwork when available.
 *      All surfaces import from "../lib/icons" (or "../../lib/icons"),
 *      not directly from "lucide-react".
 *   2. Brand/product logos (model providers, file types, third-party brands)
 *      use @lobehub/icons or @iconify/react — never lucide, never custom SVG.
 *   3. No emoji or glyph characters as icons in components. The only
 *      exception is AgentAvatar, the per-agent identity art system.
 *   4. Default size 14–16px; stroke comes from --mc-icon-stroke in components.css.
 *
 * The list below is exactly the set already in use across src.v2 — add new
 * lucide icons here first, then import from this module.
 */
/** Semantic controls share the reference artwork across every surface. */
export {
  AudioLines,
  MicOff,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
  AppWindow,
  BarChart3,
  Book,
  Brain,
  BriefcaseBusiness,
  DollarSign,
  Dumbbell,
  Earth,
  Flower2,
  FunctionSquare,
  GraduationCap,
  Heart,
  Logs,
  Music,
  Palette,
  PawPrint,
  Plane,
  Pin,
  Popcorn,
  Scale,
  Settings2,
  Sprout,
  Star,
  Stethoscope,
  Weight,
  Archive,
  AtSign,
  Blend,
  Blocks,
  BookOpenText,
  Bot,
  Box,
  Braces,
  Bug,
  CalendarClock,
  Cable,
  CheckCircle,
  CheckCircle2,
  Circle,
  CircleAlert,
  CircleDashed,
  CirclePause,
  CircleX,
  CircleSlash2,
  ClipboardCopy,
  Code2,
  Columns2,
  Command,
  Copy,
  Cpu,
  CornerDownLeft,
  Database,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  FileCode2,
  FileImage,
  FileSearch,
  FileText,
  FileType,
  FileWarning,
  Files,
  FolderTree,
  FlaskConical,
  Gauge,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  GitCompare,
  History,
  HeartPulse,
  Image,
  Image as ImageIcon,
  Info,
  Layers,
  Keyboard,
  Lightbulb,
  Link,
  ListChecks,
  ListEnd,
  LoaderCircle,
  LockKeyhole,
  Maximize2,
  Minimize2,
  MessageCircle,
  MessageCirclePlus,
  MessageSquare,
  MessageSquarePlus,
  MessageSquareText,
  MessagesSquare,
  Minus,
  Monitor,
  MonitorPlay,
  Moon,
  Mic,
  Paperclip,
  Pause,
  Pencil,
  PencilLine,
  Play,
  Puzzle,
  Quote,
  RefreshCcw,
  RotateCcw,
  RotateCw,
  Rows3,
  Save,
  Send,
  ServerOff,
  ShieldCheck,
  ShieldQuestion,
  Sparkles,
  Square,
  SquarePlus,
  Sun,
  Target,
  TimerOff,
  Trash2,
  TriangleAlert,
  Undo2,
  Upload,
  UserRoundCog,
  UserRound,
  Wrench,
  XCircle,
  ArrowUpRight,
  BookOpen,
  FileCog,
  FolderGit2,
  Hand,
  HardDrive,
  LogIn,
  LogOut,
  MousePointer2,
  Webhook,
  Workflow,
} from "lucide-react";

export { ArrowLeft, ArrowRight, ArrowUp, ArrowDown, ArrowDownLg20, Bell, Check, ChevronDown, ChevronUp, ChevronRight, ChevronLeft, Clock, Clock3, FileDiff, Folder, FolderClosed, FolderOpen, GitBranch, Globe, Globe2, House, Laptop, List, MoreHorizontal, PanelLeft, PanelRight, PanelRightOpen, PanelRightClose, Plugin, Plus, RefreshCw, Search, Settings, ShieldAlert, SquarePen, SquareTerminal, TerminalSquare, Terminal, X } from "./codex-source-icons";

export { AlertTriangle, Ban, CheckCheck, ClipboardPaste, Cookie, Crosshair, FileOutput, FilePenLine, FilePlus2, FoldVertical, FolderMinus, FolderPlus, GitCommitHorizontal, Github, GripVertical, ListFilter, ListOrdered, Network, PlugZap, Presentation, SaveAll, Scan, ScanLine, Scissors, Server, Sheet, SlidersHorizontal, Smartphone, UnfoldVertical, WrapText, Zap } from "lucide-react";

export { ImageView } from "./codex-source-icons";

export type { LucideIcon } from "lucide-react";

export { EnableWordWrap } from "./file-viewer-source-icons";
export { DisableWordWrap } from "./file-viewer-source-icons";
export { EnableRichView } from "./file-viewer-source-icons";
export { DisableRichView } from "./file-viewer-source-icons";
export { OpenFile } from "./file-source-icons";

import { createElement } from "react";
// @ts-expect-error Monaco's internal registered icons have no public declarations.
import { Codicon } from "../../node_modules/monaco-editor/esm/vs/base/common/codicons.js";
// @ts-expect-error Reuse the same untyped icon registry consumed by iconsStyleSheet.
import { getIconRegistry, IconContribution } from "../../node_modules/monaco-editor/esm/vs/platform/theme/common/iconRegistry.js";
// @ts-expect-error Use Monaco's own CSS quoting for its escaped font character.
import { stringValue } from "../../node_modules/monaco-editor/esm/vs/base/browser/cssValue.js";

const iconRegistry = getIconRegistry();
const preserveCaseGlyph: string = IconContribution.getDefinition(iconRegistry.getIcon(Codicon.preserveCase.id), iconRegistry).fontCharacter;

/** The same registered Codicon used by Monaco's replacement input. */
export function PreserveCase({ size = 16 }: { size?: number }) {
  return createElement("span", { className: "codicon codicon-preserve-case", "aria-hidden": true,
    style: { width: size, height: size, fontSize: size,
      "--vscode-icon-preserve-case-content": stringValue(preserveCaseGlyph) } });
}
