// 离线 React 19 / JSX 沙箱运行时入口。
// 由 client/vite.config.js 的 cguiJsxSandboxRuntimePlugin() 使用 esbuild 懒打包为
// 浏览器 IIFE 并在沙箱引导层私有闭包内评估，不向 window 暴露全局变量。
// 仅按具名列表导入高频图标，禁止全量通配导入 lucide-react（防止打包体积暴增）。

import * as ReactNS from 'react';
import * as ReactDOMNS from 'react-dom';
import * as ReactDOMClientNS from 'react-dom/client';
import * as ReactJsxRuntimeNS from 'react/jsx-runtime';
import {
  // 导航与箭头 (13)
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  Home,
  Menu,
  MoreHorizontal,
  // 操作与编辑 (20)
  Check,
  CheckCircle,
  CheckCircle2,
  Copy,
  Download,
  Edit,
  Pencil,
  Plus,
  Minus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  Share2,
  Trash2,
  Upload,
  X,
  XCircle,
  Filter,
  // 状态与安全 (12)
  AlertCircle,
  AlertTriangle,
  Info,
  HelpCircle,
  Bell,
  Loader2,
  Sparkles,
  Zap,
  Flame,
  Shield,
  Lock,
  Unlock,
  // 媒体与播放 (8)
  Play,
  Pause,
  Square,
  Volume2,
  Image,
  Camera,
  Video,
  Mic,
  // 数据与图表 (10)
  BarChart2,
  BarChart3,
  LineChart,
  PieChart,
  TrendingUp,
  TrendingDown,
  Activity,
  Database,
  Layers,
  LayoutDashboard,
  // 文件与开发 (13)
  File,
  FileText,
  FileCode,
  Folder,
  Code,
  Code2,
  Terminal,
  GitBranch,
  Bug,
  Cpu,
  Server,
  Globe,
  Link,
  // 界面与主题 (9)
  Sun,
  Moon,
  Settings,
  SlidersHorizontal,
  Eye,
  EyeOff,
  Star,
  Heart,
  Bookmark,
  // 人物、时间与商业 (11)
  User,
  Users,
  Mail,
  MessageSquare,
  Calendar,
  Clock,
  ShoppingCart,
  CreditCard,
  DollarSign,
  Trophy,
  Target,
} from 'lucide-react';

// 96 个内置高频 Lucide 图标具名映射表
const LUCIDE_ICONS = {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  Home,
  Menu,
  MoreHorizontal,
  Check,
  CheckCircle,
  CheckCircle2,
  Copy,
  Download,
  Edit,
  Pencil,
  Plus,
  Minus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  Share2,
  Trash2,
  Upload,
  X,
  XCircle,
  Filter,
  AlertCircle,
  AlertTriangle,
  Info,
  HelpCircle,
  Bell,
  Loader2,
  Sparkles,
  Zap,
  Flame,
  Shield,
  Lock,
  Unlock,
  Play,
  Pause,
  Square,
  Volume2,
  Image,
  Camera,
  Video,
  Mic,
  BarChart2,
  BarChart3,
  LineChart,
  PieChart,
  TrendingUp,
  TrendingDown,
  Activity,
  Database,
  Layers,
  LayoutDashboard,
  File,
  FileText,
  FileCode,
  Folder,
  Code,
  Code2,
  Terminal,
  GitBranch,
  Bug,
  Cpu,
  Server,
  Globe,
  Link,
  Sun,
  Moon,
  Settings,
  SlidersHorizontal,
  Eye,
  EyeOff,
  Star,
  Heart,
  Bookmark,
  User,
  Users,
  Mail,
  MessageSquare,
  Calendar,
  Clock,
  ShoppingCart,
  CreditCard,
  DollarSign,
  Trophy,
  Target,
};

// 已告警过的未收录图标名集合，避免重渲染刷屏
const warnedMissingIcons = new Set();
const fallbackIconCache = Object.create(null);

function createFallbackIcon(iconName) {
  if (fallbackIconCache[iconName]) return fallbackIconCache[iconName];
  const FallbackIcon = function FallbackIcon(props) {
    const p = props || {};
    const size = p.size != null ? p.size : 20;
    const strokeWidth = p.strokeWidth != null ? p.strokeWidth : 2;
    const color = p.color != null ? p.color : 'currentColor';
    const svgProps = {
      xmlns: 'http://www.w3.org/2000/svg',
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: color,
      strokeWidth,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'data-lucide-fallback': iconName,
      'aria-label': p['aria-label'] || iconName,
      className: p.className,
      style: p.style,
    };
    return ReactNS.createElement(
      'svg',
      svgProps,
      ReactNS.createElement('rect', { x: 4, y: 4, width: 16, height: 16, rx: 3 }),
      ReactNS.createElement('circle', { cx: 12, cy: 12, r: 2 }),
    );
  };
  FallbackIcon.displayName = `FallbackIcon(${iconName})`;
  fallbackIconCache[iconName] = FallbackIcon;
  return FallbackIcon;
}

// 安全 Proxy：未收录的大写图标名返回温和占位 SVG 并 console.warn（每种名称仅告警一次）
const lucideTarget = Object.assign({ __esModule: true }, LUCIDE_ICONS);
const lucideProxy = new Proxy(lucideTarget, {
  get(target, prop, receiver) {
    if (prop === 'default') return receiver;
    if (prop === '__esModule') return true;
    if (Object.prototype.hasOwnProperty.call(target, prop)) {
      return target[prop];
    }
    if (typeof prop !== 'string') return undefined;
    // 跳过 JS / React / Promise 协议内部属性，避免被误判为组件
    if (
      prop === 'then' ||
      prop === 'toJSON' ||
      prop === '$$typeof' ||
      prop === 'prototype' ||
      prop === 'constructor' ||
      prop === 'valueOf' ||
      prop === 'toString' ||
      !/^[A-Z][A-Za-z0-9]*$/.test(prop)
    ) {
      return undefined;
    }
    if (!warnedMissingIcons.has(prop)) {
      warnedMissingIcons.add(prop);
      try {
        console.warn(`[jsx-sandbox] lucide-react 图标 "${prop}" 未收录在离线内置子集中，已降级为占位图标`);
      } catch {
        // 忽略受限 console 异常
      }
    }
    return createFallbackIcon(prop);
  },
});

function wrapEsmModule(ns) {
  const base = ns && ns.default && typeof ns.default === 'object' ? ns.default : ns;
  const mod = Object.assign({ __esModule: true }, ns, base);
  mod.default = mod;
  return mod;
}

const reactModule = wrapEsmModule(ReactNS);
const reactDomModule = wrapEsmModule(ReactDOMNS);
const reactDomClientModule = wrapEsmModule(ReactDOMClientNS);
const reactJsxRuntimeModule = Object.assign(
  { __esModule: true },
  ReactJsxRuntimeNS,
  {
    Fragment: ReactJsxRuntimeNS.Fragment || ReactNS.Fragment,
    jsx: ReactJsxRuntimeNS.jsx,
    jsxs: ReactJsxRuntimeNS.jsxs,
  },
);
reactJsxRuntimeModule.default = reactJsxRuntimeModule;

// 兼容可能显式 require('react/jsx-dev-runtime') 的代码
const reactJsxDevRuntimeModule = Object.assign(
  { __esModule: true },
  reactJsxRuntimeModule,
  {
    jsxDEV: ReactJsxRuntimeNS.jsx,
  },
);
reactJsxDevRuntimeModule.default = reactJsxDevRuntimeModule;

export const SANDBOX_MODULES = Object.freeze({
  react: reactModule,
  'react-dom': reactDomModule,
  'react-dom/client': reactDomClientModule,
  'react/jsx-runtime': reactJsxRuntimeModule,
  'react/jsx-dev-runtime': reactJsxDevRuntimeModule,
  'lucide-react': lucideProxy,
});

export const BUILTIN_LUCIDE_ICON_COUNT = Object.keys(LUCIDE_ICONS).length;
