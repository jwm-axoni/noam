import type { ComponentType, SVGProps } from "react";
import {
  Baby,
  BookOpen,
  Bot,
  Briefcase,
  CalendarClock,
  CircleUser,
  Clock,
  Database,
  File,
  FileText,
  FolderKanban,
  Handshake,
  House,
  Inbox,
  Laptop,
  Lock,
  Megaphone,
  Palette,
  Plane,
  Plug,
  ReceiptText,
  Scale,
  ShieldCheck,
  Star,
  Tag,
  Users,
  Workflow,
} from "lucide-react";
import { DynamicIcon, iconNames, type IconName } from "lucide-react/dynamic";
import { itemColorValue } from "../lib/appearance";
import type { ShownIcon } from "./iconModel";

// One outline icon in one colour (picked "Outline icons with a color you
// pick"). The icons every screen draws come with the page; anything else a
// person found in the picker is fetched on first use, and shows the plain page
// until it lands.

type Glyph = ComponentType<SVGProps<SVGSVGElement>>;

const BUILT_IN: Record<string, Glyph> = {
  baby: Baby,
  "book-open": BookOpen,
  bot: Bot,
  briefcase: Briefcase,
  "calendar-clock": CalendarClock,
  "circle-user": CircleUser,
  clock: Clock,
  database: Database,
  file: File,
  "file-text": FileText,
  "folder-kanban": FolderKanban,
  handshake: Handshake,
  house: House,
  inbox: Inbox,
  laptop: Laptop,
  lock: Lock,
  megaphone: Megaphone,
  palette: Palette,
  plane: Plane,
  plug: Plug,
  "receipt-text": ReceiptText,
  scale: Scale,
  "shield-check": ShieldCheck,
  star: Star,
  tag: Tag,
  users: Users,
  workflow: Workflow,
};

const KNOWN = new Set<string>(iconNames);
const PLAIN = () => <File aria-hidden="true" />;

/** Every icon name the library has, for the picker's "Find an icon". */
export const ALL_ICON_NAMES: readonly string[] = iconNames;

export function Glyph({ id }: { id: string }) {
  const Built = BUILT_IN[id];
  if (Built) return <Built aria-hidden="true" />;
  if (KNOWN.has(id)) return <DynamicIcon name={id as IconName} fallback={PLAIN} aria-hidden="true" />;
  return <File aria-hidden="true" />;
}

export function PageIcon({ icon, className = "" }: { icon: Pick<ShownIcon, "id" | "color">; className?: string }) {
  return (
    <span className={`web-page-icon${className ? ` ${className}` : ""}`} style={{ color: itemColorValue(icon.color) }}>
      <Glyph id={icon.id} />
    </span>
  );
}
