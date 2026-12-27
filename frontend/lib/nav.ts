import {
  Activity,
  CircleUser,
  Gauge,
  History,
  KeyRound,
  LayoutDashboard,
  Rows3,
  Route,
  Users,
  Webhook,
  type LucideIcon,
} from "lucide-react";

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  adminOnly?: boolean;
}

const NAV: { heading?: string; items: NavItem[] }[] = [
  { items: [{ href: "/overview", label: "Overview", icon: LayoutDashboard }] },
  {
    heading: "Traffic",
    items: [
      { href: "/requests", label: "Requests", icon: Rows3 },
      { href: "/routes", label: "Routes", icon: Route },
      { href: "/keys", label: "API keys", icon: KeyRound },
      { href: "/rate-limit", label: "Rate limit", icon: Gauge },
    ],
  },
  {
    heading: "Signals",
    items: [
      { href: "/anomalies", label: "Anomalies", icon: Activity },
      { href: "/webhooks", label: "Webhooks", icon: Webhook },
    ],
  },
  {
    heading: "Workspace",
    items: [
      { href: "/team", label: "Team", icon: Users },
      { href: "/activity", label: "Activity", icon: History, adminOnly: true },
      { href: "/account", label: "Account", icon: CircleUser },
    ],
  },
];

/** Leaves out what the API would refuse this person. */
export const navFor = (isAdmin: boolean) =>
  NAV.map((group) => ({ ...group, items: group.items.filter((item) => isAdmin || !item.adminOnly) }));
