import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  BookOpenText,
  BrainCircuit,
  CheckCheck,
  CheckSquare,
  Copy,
  Download,
  Ellipsis,
  Eraser,
  FileArchive,
  GitBranch,
  ImagePlus,
  Info,
  LibraryBig,
  ListChecks,
  Menu,
  MessageSquare,
  Network,
  PenLine,
  Pin,
  Plus,
  RefreshCw,
  Reply,
  Search,
  SendHorizontal,
  Settings2,
  Square,
  Star,
  Theater,
  Trash2,
  Upload,
  UsersRound,
  X,
  createElement,
  type IconNode,
} from "lucide";

const iconNodes = {
  archive: Archive,
  archiveRestore: ArchiveRestore,
  arrowDown: ArrowDown,
  arrowUp: ArrowUp,
  book: BookOpenText,
  brain: BrainCircuit,
  checkCheck: CheckCheck,
  checkSquare: CheckSquare,
  copy: Copy,
  download: Download,
  ellipsis: Ellipsis,
  eraser: Eraser,
  fileArchive: FileArchive,
  gitBranch: GitBranch,
  imagePlus: ImagePlus,
  info: Info,
  library: LibraryBig,
  listChecks: ListChecks,
  menu: Menu,
  message: MessageSquare,
  network: Network,
  pen: PenLine,
  pin: Pin,
  plus: Plus,
  refresh: RefreshCw,
  reply: Reply,
  search: Search,
  send: SendHorizontal,
  settings: Settings2,
  square: Square,
  star: Star,
  theater: Theater,
  trash: Trash2,
  upload: Upload,
  users: UsersRound,
  x: X,
} satisfies Record<string, IconNode>;

export type IconName = keyof typeof iconNodes;

export function icon(name: IconName, className = "ui-icon"): string {
  return createElement(iconNodes[name], {
    "aria-hidden": "true",
    focusable: "false",
    class: className,
  }).outerHTML;
}

export function paintStaticIcons(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>("[data-icon]").forEach((slot) => {
    const name = slot.dataset.icon as IconName | undefined;
    if (name && name in iconNodes) slot.innerHTML = icon(name);
  });
}
