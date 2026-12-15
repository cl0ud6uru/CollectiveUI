"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Dialog as D } from "radix-ui";
import { ArrowDown, ArrowUp, CircleAlert, CornerDownLeft, Loader2, MessageSquare, RotateCw, Search, SearchX, SquarePen, Users, X } from "lucide-react";
import { BotAvatar } from "@/components/bots/bot-avatar";
import { shortTime } from "@/components/sidebar/group-by-date";
import { useShell } from "./shell-context";

type Hit = { conversationId: string; title: string; snippet: string | null; updatedAt: string; isGroup?: boolean };
type Result = { hits: Hit[] } | { error: true };

const row = "flex min-h-11 items-center gap-3 rounded-xl px-3 py-2 text-sm hover:bg-hover focus-visible:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";
const heading = "px-3 pb-1 pt-3 text-xs font-medium text-muted";
const control = "grid size-9 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent";

export function SearchDialog() {
  const { searchOpen, setSearchOpen } = useShell();
  return (
    <D.Root open={searchOpen} onOpenChange={setSearchOpen}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <SearchContent />
      </D.Portal>
    </D.Root>
  );
}

// Keep query state inside the portal so closing search cancels the request and clears the results.
function SearchContent() {
  const { setSearchOpen, setMobileOpen, conversations, bots } = useShell();
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [text, setText] = useState("");
  const [result, setResult] = useState<Result | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [allBots, setAllBots] = useState(false);
  const query = text.trim();
  const hits = result && "hits" in result ? result.hits : null;
  const chats: Hit[] = query ? hits ?? [] : conversations.slice(0, 8).map((c) => ({
    conversationId: c.id, title: c.title, updatedAt: c.updatedAt, snippet: null, isGroup: c.isGroup,
  }));
  const term = query.toLowerCase();
  const botHits = term
    ? bots.filter((b) => `${b.name} ${b.label ?? ""}`.toLowerCase().includes(term))
    : bots.filter((b) => !b.hidden).slice(0, 4);
  const count = botHits.length + chats.length;

  useEffect(() => {
    if (!query) return;
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`, { signal: ctrl.signal });
        if (!res.ok) throw new Error();
        const { results } = await res.json();
        if (!Array.isArray(results)) throw new Error();
        if (!ctrl.signal.aborted) setResult({ hits: results });
      } catch {
        if (!ctrl.signal.aborted) setResult({ error: true });
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [query, attempt]);

  function changeText(next: string) {
    if (query !== next.trim()) {
      setResult(null);
      setAllBots(false);
    }
    setText(next);
  }

  function navigate() {
    opener.current = null;
    setSearchOpen(false);
    setMobileOpen(false);
  }

  // Use real links so Tab, Enter and opening a result in a new tab keep their native behavior.
  function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const links = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("a[href], [data-show-bots]"));
    if (!links.length) return;
    const index = links.findIndex((link) => link === event.target);
    if (index === -1 && event.target !== input.current) return;
    event.preventDefault();
    const next = event.key === "ArrowDown" ? index + 1 : index === -1 ? links.length - 1 : index - 1;
    (links[next] ?? input.current)?.focus();
  }

  return (
    <D.Content
      className="fixed left-1/2 top-3 z-50 flex max-h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] max-w-2xl -translate-x-1/2 flex-col overflow-hidden rounded-2xl border border-border bg-dialog shadow-2xl sm:top-[10dvh] sm:max-h-[80dvh]"
      onOpenAutoFocus={() => { opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (opener.current?.isConnected) opener.current.focus();
      }}
      onKeyDown={moveFocus}
    >
      <D.Title className="sr-only">Search chats</D.Title>
      <D.Description className="sr-only">Find bots and conversations. Use the up and down arrows to move between results and Enter to open one.</D.Description>
      <div className="flex shrink-0 items-center gap-1 border-b border-border pl-3 pr-1 has-[input:focus-visible]:border-muted sm:px-4">
        <Search aria-hidden className="mr-1 size-5 shrink-0 text-muted sm:mr-2" />
        <input
          ref={input}
          aria-label="Search chats and bots"
          value={text}
          onChange={(e) => changeText(e.target.value)}
          placeholder="Search chats and bots..."
          className="h-14 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted"
        />
        {text && (
          <button type="button" aria-label="Clear search" className={control} onClick={() => { changeText(""); input.current?.focus(); }}>
            <X aria-hidden className="size-4" />
          </button>
        )}
        <D.Close aria-label="Close search" className="h-9 rounded-lg px-2 text-sm font-medium text-muted hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent">
          <span className="sm:hidden">Cancel</span>
          <kbd className="hidden rounded-md border border-border px-1.5 py-1 font-sans text-xs sm:inline">Esc</kbd>
        </D.Close>
      </div>
      <div className="min-h-0 overflow-y-auto overscroll-contain p-2 sm:max-h-[60dvh]">
        {!query && (
          <Link href="/" onClick={navigate} className={row}>
            <SquarePen aria-hidden className="size-5 text-muted" /> New chat
          </Link>
        )}
        {botHits.length > 0 && (
          <>
            <div className="flex items-baseline justify-between">
              <h3 className={heading}>Bots</h3>
              {botHits.length > 6 && (
                <button type="button" data-show-bots aria-expanded={allBots} onClick={() => setAllBots(!allBots)}
                  className="min-h-9 rounded-lg px-3 text-xs font-medium text-muted hover:bg-hover hover:text-fg">
                  {allBots ? "Show fewer bots" : `Show all ${botHits.length} bots`}
                </button>
              )}
            </div>
            {(allBots ? botHits : botHits.slice(0, 6)).map((b) => (
              <Link key={b.id} prefetch={false} href={`/?bot=${b.id}`} onClick={navigate} className={row}>
                <BotAvatar botId={b.id} value={b.icon} size={24} className="size-6 shrink-0" />
                <span className="truncate font-medium">{b.name}</span>
                {b.label && <span className="max-w-[40%] truncate text-xs text-muted">{b.label}</span>}
              </Link>
            ))}
          </>
        )}
        {query && !result && (
          <p role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-muted">
            <Loader2 aria-hidden className="size-4 motion-safe:animate-spin" /> Searching chats…
          </p>
        )}
        {result && "error" in result && (
          <div className="flex flex-col items-center gap-3 py-6 text-sm">
            <CircleAlert aria-hidden className="size-6 text-muted" />
            <p role="alert" className="font-medium">Couldn’t search chats</p>
            <button type="button" className="flex min-h-10 items-center gap-2 rounded-full border border-border px-4 font-medium hover:bg-hover" onClick={() => {
              setResult(null);
              setAttempt((n) => n + 1);
              input.current?.focus();
            }}>
              <RotateCw aria-hidden className="size-4" /> Try again
            </button>
          </div>
        )}
        {hits && hits.length === 0 && !botHits.length && (
          <div role="status" className="flex flex-col items-center gap-1 px-3 py-8 text-center text-sm">
            <SearchX aria-hidden className="mb-2 size-6 text-muted" />
            <p className="font-medium">No matching chats or bots</p>
            <p className="text-muted">Try a different name or keyword.</p>
          </div>
        )}
        {hits && count > 0 && (
          <p className="sr-only" role="status">{count === 1 ? "1 result found." : `${count} results found.`}</p>
        )}
        {chats.length > 0 && <h3 className={heading}>{query ? "Chats" : "Recent chats"}</h3>}
        {chats.map((chat) => {
          const Icon = chat.isGroup ? Users : MessageSquare;
          return (
            <Link key={chat.conversationId} href={`/c/${chat.conversationId}`} onClick={navigate} className={row}>
              <Icon aria-hidden className="mx-0.5 size-5 shrink-0 text-muted" />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className="line-clamp-2 flex-1 wrap-anywhere sm:truncate">{chat.title || "Untitled chat"}</span>
                  <time dateTime={chat.updatedAt} className="hidden shrink-0 text-xs tabular-nums text-muted min-[400px]:inline">{shortTime(chat.updatedAt)}</time>
                </span>
                {chat.snippet && (
                  <span
                    className="mt-0.5 line-clamp-2 text-sm text-muted wrap-anywhere [&_mark]:rounded-sm [&_mark]:bg-hover [&_mark]:font-semibold [&_mark]:text-fg"
                    dangerouslySetInnerHTML={{ __html: chat.snippet }}
                  />
                )}
              </span>
            </Link>
          );
        })}
      </div>
      {(!query || botHits.length > 0 || !!hits?.length) && (
        <div aria-hidden className="hidden shrink-0 items-center gap-4 border-t border-border px-5 py-3 text-xs text-muted sm:flex">
          <span className="flex items-center"><ArrowUp className="size-3.5" /><ArrowDown className="mr-1.5 size-3.5" />Navigate</span>
          <span className="flex items-center gap-1.5"><CornerDownLeft className="size-3.5" />Open</span>
        </div>
      )}
    </D.Content>
  );
}
