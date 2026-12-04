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
  Camera,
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
  PictureInPicture2,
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
  Hand,
  HardDrive,
  LogIn,
  LogOut,
  MousePointer2,
  Webhook,
  Workflow,
} from "lucide-react";

export { ArrowLeft, ArrowRight, ArrowUp, ArrowDown, ArrowDownLg20, Bell, Check, ChevronDown, ChevronUp, ChevronRight, ChevronLeft, Clock, Clock3, FileDiff, Folder, FolderClosed, FolderGit2, FolderMinus, FolderOpen, FolderPlus, FolderTree, GitBranch, Globe, Globe2, House, Laptop, List, MoreHorizontal, PanelLeft, PanelRight, PanelRightOpen, PanelRightClose, Plugin, Plus, RefreshCw, Search, Settings, ShieldAlert, SquarePen, SquareTerminal, TerminalSquare, Terminal, X } from "./codex-source-icons";

export { Activity, AlertTriangle, Ban, CheckCheck, ClipboardPaste, Cookie, Crosshair, FileOutput, FilePenLine, FilePlus2, FoldVertical, GitCommitHorizontal, Github, GripVertical, ListFilter, ListOrdered, Network, PanelBottom, PlugZap, Presentation, SaveAll, Scan, ScanLine, Scissors, Server, Sheet, SlidersHorizontal, Smartphone, UnfoldVertical, WrapText, Zap } from "lucide-react";

export { ImageView } from "./codex-source-icons";

export type { LucideIcon, LucideProps } from "lucide-react";

export { EnableWordWrap } from "./file-viewer-source-icons";
export { DisableWordWrap } from "./file-viewer-source-icons";
export { EnableRichView } from "./file-viewer-source-icons";
export { DisableRichView } from "./file-viewer-source-icons";
export { OpenFile } from "./file-source-icons";

import { createElement, type CSSProperties } from "react";

// Codicon.preserveCase font character (\eb2e) from VS Code's codicon font.
// Kept inline so shared icon imports never pull Monaco internals into the initial bundle.
const PRESERVE_CASE_GLYPH_CSS = "'\\eb2e'";

/** The same registered Codicon used by Monaco's replacement input. */
export function PreserveCase({ size = 16 }: { size?: number }) {
  return createElement("span", {
    className: "codicon codicon-preserve-case",
    "aria-hidden": true,
    style: {
      width: size,
      height: size,
      fontSize: size,
      "--vscode-icon-preserve-case-content": PRESERVE_CASE_GLYPH_CSS,
    } as CSSProperties,
  });
}
