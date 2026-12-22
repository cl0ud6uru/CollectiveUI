"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Activity, AppWindow, ArrowLeft, BarChart3, BookOpen, Bot, Container, PawPrint, Plug, ServerCog, Settings, Terminal, Users, UsersRound, Wallet, Wrench } from "lucide-react";
import { cn } from "@/lib/utils";

const GROUPS = [
  { label: "Insights", items: [
    { href: "/admin", label: "Usage", icon: BarChart3 },
    { href: "/admin/spending", label: "Provider spending", icon: Wallet },
    { href: "/admin/activity", label: "Activity", icon: Activity },
  ] },
  { label: "People", items: [
    { href: "/admin/users", label: "Users", icon: Users },
    { href: "/admin/groups", label: "Groups", icon: UsersRound },
  ] },
  { label: "Bots", items: [
    { href: "/admin/bots", label: "Bots", icon: Bot },
    { href: "/admin/tools", label: "Bots & tools", icon: Wrench },
    { href: "/admin/pets", label: "Pets", icon: PawPrint },
  ] },
  { label: "Models & connections", items: [
    { href: "/admin/apps", label: "Connections", icon: AppWindow },
    { href: "/admin/mcp", label: "MCP servers", icon: Plug },
    { href: "/admin/hermes", label: "Managed Hermes", icon: ServerCog },
  ] },
  { label: "Workspaces", items: [
    { href: "/admin/sandboxes", label: "Workspaces", icon: Terminal },
    { href: "/admin/workspace-templates", label: "Workspace templates", icon: BookOpen },
    { href: "/admin/docker-sandboxes", label: "Docker Sandboxes", icon: Container },
  ] },
  { label: "System", items: [
    { href: "/admin/settings", label: "Settings", icon: Settings },
  ] },
];

export function AdminNav({ appName }: { appName: string }) {
  const pathname = usePathname();
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The phone menu scrolls sideways; keep the current page visible in it.
    const menu = menuRef.current;
    const active = menu?.querySelector('[aria-current="page"]');
    if (!menu || !active) return;
    const box = menu.getBoundingClientRect(), item = active.getBoundingClientRect();
    if (item.left < box.left || item.right > box.right) menu.scrollLeft += item.left - box.left - (box.width - item.width) / 2;
  }, [pathname]);
  return (
    <nav aria-label="Admin" className="min-w-0 shrink-0 border-b border-border bg-sidebar md:h-full md:w-[240px] md:overflow-y-auto md:border-b-0 md:border-r">
      <div className="flex items-center gap-2 px-4 py-4">
        <Link href="/" className="flex min-w-0 max-w-full items-center gap-2 rounded-lg px-1 py-1 text-sm text-muted hover:text-fg">
          <ArrowLeft className="h-4 w-4 shrink-0" /> <span className="truncate">Back to {appName}</span>
        </Link>
      </div>
      <div className="px-4 pb-2 text-xs font-medium uppercase tracking-wide text-subtle md:sr-only">Admin</div>
      <div ref={menuRef} className="flex gap-1 overflow-x-auto px-2 pb-3 md:flex-col md:gap-4 md:overflow-visible">
        {GROUPS.map((group) => (
          <div key={group.label} role="group" aria-label={group.label} className="flex shrink-0 gap-1 md:flex-col md:gap-0.5">
            <div aria-hidden className="hidden px-3 pb-1 text-xs font-medium text-subtle md:block">{group.label}</div>
            {group.items.map(({ href, label, icon: Icon }) => {
              const active = href === "/admin" ? pathname === "/admin" : pathname.startsWith(href);
              return (
                <Link
                  key={href}
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className={cn("flex items-center gap-2.5 whitespace-nowrap rounded-lg px-3 py-2 text-sm hover:bg-hover md:py-1.5", active && "bg-hover font-medium")}
                >
                  <Icon className="h-4 w-4" /> {label}
                </Link>
              );
            })}
          </div>
        ))}
      </div>
    </nav>
  );
}
