"use client";

import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { ArrowUp, AtSign, FileText, Loader2, Mic, Paperclip, Plus, Sparkles, Square, X } from "lucide-react";
import { BotAvatar } from "@/components/bots/bot-avatar";
import { Tip } from "@/components/ui/tooltip";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger } from "@/components/ui/menu";
import { cn } from "@/lib/utils";
import type { HermesModelRoute } from "@/lib/chat/hermes-commands";
import { hermesCommandMatches, insertCommandIntoDraft, type ComposerCommand } from "@/lib/chat/composer-commands";
import type { ReplyContext } from "@/lib/chat/reply";

export type UploadedFile = { id: string; url: string; filename: string; mediaType: string };
type PendingFile = { key: string; filename: string; mediaType: string; preview?: string; uploaded?: UploadedFile; error?: string };

/** Tracks typing intent across disabled controls and chat layout changes. */
export type ComposerFocusState = { restore: boolean; initialized: boolean };

export type ComposerHandle = { focus: () => void; setText: (t: string, ownedReplyMention?: string | null, focus?: boolean) => void; restoreDraft: (text: string, files: UploadedFile[], mention: string | null) => void; appendText: (t: string) => void; suggest: (t: string, suggestions: string[]) => void; setReplyMention: (prefix: string | null) => void; getReplyMention: () => string | null; submit: (text?: string) => Promise<void> };

/** Office apps put a picture beside copied text; file managers put the file's own name or path there instead. */
function hasPastedText(clipboard: DataTransfer, files: File[]) {
  const lines = clipboard.getData("text/plain").split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
  return lines.some((line) => !files.some((file) => line === file.name || line.endsWith(`/${file.name}`) || line.endsWith(`\\${file.name}`)));
}

type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

function speechCtor(): (new () => SpeechRecognitionLike) | undefined {
  if (typeof window === "undefined") return undefined;
  const w = window as unknown as Record<string, unknown>;
  return (w.SpeechRecognition ?? w.webkitSpeechRecognition) as (new () => SpeechRecognitionLike) | undefined;
}
const noopSubscribe = () => () => {};

export const Composer = forwardRef<
  ComposerHandle,
  {
    /** `starter`: the text came from a starter prompt, so the typed draft stays in the composer. */
    onSend: (text: string, files: UploadedFile[], starter: boolean) => void | boolean | Promise<void | boolean>;
    onStop: () => void;
    busy: boolean;
    stopping?: boolean;
    sendDisabled?: boolean;
    disabled?: boolean;
    tools?: React.ReactNode;
    placeholder?: string;
    skills?: { slug: string; name: string; description: string }[];
    hermesCommands?: { models: string[]; routes: HermesModelRoute[]; requested: string | null; discoveryNote: string };
    /** What the "/" button lists; only commands this chat can run. Undefined hides the button. */
    commands?: ComposerCommand[];
    /** group chats: bots that can be @mentioned */
    mentions?: { id?: string; name: string; icon: string | null; label?: string | null }[];
    autoFocus?: boolean;
    focusState?: React.RefObject<ComposerFocusState>;
    /** Send button colour (a bot chat uses the bot's colour, like ChatGPT dots). */
    tint?: { bg: string; fg: string };
    voiceActive?: boolean;
    replyTo?: ReplyContext | null;
    onCancelReply?: () => void;
  }
>(function Composer({ onSend, onStop, busy, stopping = false, sendDisabled = false, disabled, tools, placeholder = "Ask anything", skills = [], hermesCommands, commands, mentions = [], autoFocus, focusState: sharedFocusState, tint, voiceActive = false, replyTo, onCancelReply }, ref) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [dragging, setDragging] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const sendRef = useRef<HTMLButtonElement>(null);
  const localFocusState = useRef<ComposerFocusState>({ restore: false, initialized: false });
  const focusState = sharedFocusState ?? localFocusState;
  const fileRef = useRef<HTMLInputElement>(null);
  const sendingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const mentionMenuId = useId();
  const commandButtonRef = useRef<HTMLButtonElement>(null);
  const [commandMenuOpen, setCommandMenuOpen] = useState(false);
  const commandChosen = useRef(false);
  const replyMention = useRef<string | null>(null);

  useImperativeHandle(ref, () => ({
    submit,
    focus: () => taRef.current?.focus(),
    setText: (t: string, ownedReplyMention?: string | null, focus = true) => {
      replyMention.current = ownedReplyMention ?? null;
      setText(t);
      if (focus) requestAnimationFrame(() => taRef.current?.focus());
    },
    restoreDraft: (restoredText, restoredFiles, mention) => {
      replyMention.current = mention;
      setText(current => restoredText && current ? `${restoredText}\n\n${current}` : restoredText || current);
      setFiles(current => [
        ...restoredFiles.filter(file => !current.some(existing => existing.uploaded?.url === file.url)).map(file => ({
          key: crypto.randomUUID(), filename: file.filename, mediaType: file.mediaType, uploaded: file,
        })),
        ...current,
      ]);
    },
    appendText: (t: string) => {
      setText(current => `${current}${current && !/\s$/.test(current) ? " " : ""}${t}`);
      requestAnimationFrame(() => taRef.current?.focus());
    },
    // Choosing another suggestion replaces the untouched one; anything the person typed is kept.
    suggest: (t: string, suggestions: string[]) => {
      setText(current => !current.trim() || suggestions.includes(current) ? t : `${current}${/\s$/.test(current) ? "" : " "}${t}`);
      requestAnimationFrame(() => taRef.current?.focus());
    },
    getReplyMention: () => replyMention.current,
    setReplyMention: (next: string | null) => {
      const previous = replyMention.current;
      const draft = previous && text.startsWith(previous) ? text.slice(previous.length) : text;
      const inserted = next && !draft.startsWith(next) ? next : null;
      setText(inserted ? inserted + draft : draft);
      replyMention.current = inserted;
      setMentionDismissed(true);
      requestAnimationFrame(() => taRef.current?.focus());
    },
  }));

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 240) + "px";
  }, [text]);

  useLayoutEffect(() => {
    // A disabled or replaced textarea can drop focus to body without a focusin event.
    // Explicit navigation (including a click on nonfocusable content) cancels restoration.
    const cancel = () => { focusState.current.restore = false; };
    const pointerDown = (event: PointerEvent) => { if (event.target !== taRef.current) cancel(); };
    const keyDown = (event: KeyboardEvent) => { if (event.key === "Tab") cancel(); };
    const focusIn = (event: FocusEvent) => { focusState.current.restore = event.target === taRef.current; };
    document.addEventListener("pointerdown", pointerDown, true);
    document.addEventListener("keydown", keyDown, true);
    document.addEventListener("focusin", focusIn, true);
    window.addEventListener("blur", cancel);
    return () => {
      document.removeEventListener("pointerdown", pointerDown, true);
      document.removeEventListener("keydown", keyDown, true);
      document.removeEventListener("focusin", focusIn, true);
      window.removeEventListener("blur", cancel);
    };
  }, [focusState]);

  useLayoutEffect(() => {
    if (!focusState.current.initialized) {
      focusState.current.initialized = true;
      focusState.current.restore = !!autoFocus && document.activeElement === document.body;
    }
    // Wait for search verification to re-enable the field; never focus at stream completion.
    if (focusState.current.restore && !disabled && document.activeElement === document.body && document.hasFocus()) {
      taRef.current?.focus({ preventScroll: true });
    }
  });

  // Image previews are object URLs: release each one once its chip leaves the composer, and all of them on unmount.
  const previews = useRef(new Set<string>());
  const renderedPreviews = useRef(new Set<string>());
  const uploadMounted = useRef(true);
  useEffect(() => {
    const live = new Set(files.flatMap((f) => (f.preview ? [f.preview] : [])));
    for (const url of renderedPreviews.current) if (!live.has(url)) {
      URL.revokeObjectURL(url);
      previews.current.delete(url);
    }
    renderedPreviews.current = live;
  }, [files]);
  useEffect(() => {
    const tracked = previews;
    uploadMounted.current = true;
    return () => {
      uploadMounted.current = false;
      tracked.current.forEach((url) => URL.revokeObjectURL(url));
      tracked.current.clear();
    };
  }, []);

  const upload = useCallback(async (list: FileList | File[]) => {
    for (const file of Array.from(list)) {
      if (!uploadMounted.current) return;
      const key = Math.random().toString(36).slice(2);
      const preview = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
      if (preview) previews.current.add(preview);
      setFiles((f) => [...f, { key, filename: file.name, mediaType: file.type || "application/octet-stream", preview }]);
      const form = new FormData();
      form.append("file", file);
      try {
        const res = await fetch("/api/files", { method: "POST", body: form });
        const body = await res.json();
        if (!uploadMounted.current) return;
        if (!res.ok) throw new Error(body.error ?? "Upload failed");
        setFiles((f) => f.map((x) => (x.key === key ? { ...x, uploaded: body } : x)));
      } catch (err) {
        if (!uploadMounted.current) return;
        toast.error(`${file.name}: ${err instanceof Error ? err.message : "Upload failed"}`);
        setFiles((f) => f.filter((x) => x.key !== key));
      }
    }
  }, []);

  // Dictation (Web Speech API, where the browser supports it).
  const canDictate = useSyncExternalStore(noopSubscribe, () => !!speechCtor(), () => false);
  const [listening, setListening] = useState(false);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  useEffect(() => () => {
    const recognition = recRef.current;
    if (!recognition) return;
    recRef.current = null;
    recognition.onresult = null;
    recognition.onend = null;
    recognition.abort();
  }, []);
  useEffect(() => { if (voiceActive) recRef.current?.stop(); }, [voiceActive]);
  const toggleDictation = useCallback(() => {
    if (voiceActive) return;
    if (recRef.current) {
      recRef.current.stop();
      return;
    }
    const Ctor = speechCtor();
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = navigator.language || "en-US";
    rec.continuous = true;
    rec.interimResults = false;
    rec.onresult = (e) => {
      let said = "";
      for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) said += e.results[i][0].transcript;
      if (said) setText((t) => (t && !t.endsWith(" ") ? t + " " : t) + said.trim());
    };
    rec.onend = () => {
      recRef.current = null;
      setListening(false);
    };
    recRef.current = rec;
    rec.start();
    setListening(true);
  }, [voiceActive]);

  const uploading = files.some((f) => !f.uploaded && !f.error);
  const hasContent = text.trim().length > 0 || files.some((f) => f.uploaded);
  // While a reply is running you can still send: the current turn stops and your new instruction goes next.
  const canSend = !disabled && !sendDisabled && !uploading && !submitting && hasContent;

  async function submit(starterText?: string) {
    if (starterText !== undefined && uploading) {
      toast.info("Wait for your files to finish uploading, then try again.");
      return;
    }
    const messageText = (starterText ?? text).trim();
    if (disabled || sendDisabled || uploading || submitting || sendingRef.current || (!messageText && !files.some((f) => f.uploaded))) return;
    // Return keyboard/button activation to typing before Send is disabled or becomes Stop.
    // Imperative submissions from another control do not claim the user's focus.
    if (document.activeElement === taRef.current || document.activeElement === sendRef.current) {
      taRef.current?.focus({ preventScroll: true });
      focusState.current.restore = true;
    }
    sendingRef.current = true;
    setSubmitting(true);
    const draft = text;
    const sentKeys = new Set(files.map((f) => f.key));
    try {
      const accepted = await onSend(messageText, files.flatMap((f) => (f.uploaded ? [f.uploaded] : [])), starterText !== undefined);
      if (accepted !== false) {
        if (starterText === undefined) {
          replyMention.current = null;
          setText((current) => current === draft ? "" : current);
        }
        setFiles((current) => current.filter((f) => !sentKeys.has(f.key)));
      }
    } finally {
      sendingRef.current = false;
      setSubmitting(false);
    }
  }

  const slashQuery = /^\/([\w-]*)$/.exec(text)?.[1];
  const skillMatches = !hermesCommands && !menuDismissed && slashQuery !== undefined ? skills.filter((s) => s.slug.startsWith(slashQuery.toLowerCase())).slice(0, 6) : [];
  const commandMatches = hermesCommands && !menuDismissed ? hermesCommandMatches(text, commands ?? [], hermesCommands) : [];
  const selectedIndex = Math.min(menuIndex, Math.max(0, commandMatches.length - 1));
  useEffect(() => {
    if (commandMatches.length) document.getElementById(`hermes-command-${selectedIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex, commandMatches.length]);
  function insertCommand(value: string) {
    if (commandMatches.find((c) => c.value === value)?.disabled) return;
    setText(`${value} `);
    setMenuIndex(0);
    setMenuDismissed(false);
    taRef.current?.focus();
  }
  /** Choosing from the "/" button only edits the draft; sending still needs Enter or the send button. */
  function chooseCommand(value: string) {
    commandChosen.current = true;
    setText((t) => insertCommandIntoDraft(t, value));
    setMenuIndex(0);
    setMenuDismissed(false);
  }
  const commandGroups = (["Commands", "Skills"] as const).map((group) => ({ group, items: (commands ?? []).filter((c) => c.group === group) })).filter((g) => g.items.length);
  const mentionMatch = mentions.length && !mentionDismissed ? /(^|\s)@([^@\n]{0,40})$/.exec(text) : null;
  const mentionQuery = mentionMatch?.[2].toLowerCase();
  const mentionOptions =
    mentionQuery !== undefined
      ? [...mentions, { name: "everyone", icon: null, label: "All bots in this group" }].filter((m) => m.name.toLowerCase().startsWith(mentionQuery))
      : [];
  const selectedMention = Math.min(mentionIndex, Math.max(0, mentionOptions.length - 1));
  useEffect(() => {
    if (mentionOptions.length) document.getElementById(`${mentionMenuId}-${selectedMention}`)?.scrollIntoView({ block: "nearest" });
  }, [mentionMenuId, selectedMention, mentionOptions.length]);
  function insertMention(name: string) {
    setText((t) => t.replace(/@([^@\n]{0,40})$/, `@${name} `));
    setMentionIndex(0); setMentionDismissed(true);
    taRef.current?.focus();
  }

  return (
    <div
      className="relative"
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        setDragging(false);
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        if (e.dataTransfer.files.length) upload(e.dataTransfer.files);
      }}
    >
      {commandMatches.length > 0 && (
        <div className="absolute bottom-full left-0 right-0 z-20 mb-2 rounded-2xl border border-border bg-surface p-1.5 shadow-lg" data-testid="hermes-command-menu">
          <p className="px-2.5 py-1 text-xs text-subtle">Hermes controls · ↑↓ choose · Tab / Enter complete · Esc close</p>
          <div id="hermes-command-options" role="listbox" aria-label="Hermes commands" className="max-h-[min(16rem,35dvh)] overflow-y-auto">
            {commandMatches.map((c, i) => (
              <div key={c.value}>
                {c.group && c.group !== commandMatches[i - 1]?.group && <p className="px-2.5 pb-0.5 pt-1.5 text-xs font-medium uppercase tracking-wide text-subtle">{c.group}</p>}
                <button id={`hermes-command-${i}`} role="option" aria-selected={i === selectedIndex} aria-disabled={c.disabled || undefined}
                  onMouseDown={(e) => e.preventDefault()} onClick={() => insertCommand(c.value)}
                  className={cn("flex w-full gap-2 rounded-lg px-2.5 py-2 text-left text-sm", i === selectedIndex ? "bg-hover" : "hover:bg-hover", c.disabled && "opacity-50")}>
                  <span className="max-w-[55%] shrink-0 font-mono wrap-anywhere">{c.value}</span><span className="text-muted">{c.description}</span>
                  {c.current && <span className="ml-auto shrink-0 text-xs text-subtle">current</span>}
                </button>
              </div>
            ))}
          </div>
          <p className="px-2.5 py-1 text-xs text-subtle">{hermesCommands?.discoveryNote}</p>
        </div>
      )}
      {mentionOptions.length > 0 && (
        <div className="absolute bottom-full left-0 right-0 mb-2 rounded-2xl border border-border bg-popover p-1.5 shadow-lg">
          <div className="px-2.5 py-1 text-xs text-subtle">Mention a bot · ↑↓ choose · Tab complete · Esc close</div>
          <div id={mentionMenuId} role="listbox" aria-label="Group bots" className="max-h-[min(20rem,45dvh)] overflow-y-auto">
          {mentionOptions.map((m, i) => (
            <button
              key={m.name}
              id={`${mentionMenuId}-${i}`} role="option" aria-selected={i === selectedMention}
              type="button" onMouseDown={event => event.preventDefault()}
              onClick={() => insertMention(m.name)}
              className={cn("flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-hover", i === selectedMention && "bg-hover")}
            >
              {m.name === "everyone" ? <AtSign className="h-5 w-5 text-muted" /> : <BotAvatar botId={"id" in m ? m.id : undefined} value={m.icon} className="h-5 w-5" />}
              <span className="font-medium">@{m.name}</span>
              {m.label && <span className="text-xs text-muted">{m.label}</span>}
            </button>
          ))}
          </div>
        </div>
      )}
      {skillMatches.length > 0 && (
        <div className="absolute bottom-full left-0 right-0 mb-2 max-h-[min(16rem,40dvh)] overflow-y-auto rounded-2xl border border-border bg-popover p-1.5 shadow-lg">
          <div className="px-2.5 py-1 text-xs text-muted">Skills</div>
          {skillMatches.map((s) => (
            <button
              key={s.slug}
              onClick={() => {
                setText(`/${s.slug} `);
                taRef.current?.focus();
              }}
              className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-hover"
            >
              <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
              <span>
                <span className="font-medium">/{s.slug}</span> <span className="text-muted">— {s.description}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      <div
        className={cn(
          "rounded-[26px] bg-surface p-2.5 shadow-composer ring-1 motion-safe:transition-shadow",
          dragging ? "ring-2 ring-accent" : "ring-border focus-within:ring-muted/60",
        )}
      >
        {files.length > 0 && (
          <div className="flex flex-wrap gap-2 px-1.5 pb-2 pt-1">
            {files.map((f) => (
              <div key={f.key} className="group relative">
                {f.preview ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={f.preview} alt={f.filename} className="h-14 w-14 rounded-xl object-cover" />
                ) : (
                  <div className="flex h-14 max-w-[220px] items-center gap-2 rounded-xl border border-border bg-bg px-2 pr-3">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#ff5588] text-white">
                      <FileText className="h-4 w-4" />
                    </span>
                    <span className="truncate text-sm">{f.filename}</span>
                  </div>
                )}
                {!f.uploaded && (
                  <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-black/30">
                    <Loader2 className="h-5 w-5 animate-spin text-white" />
                  </div>
                )}
                <button
                  onClick={() => setFiles((l) => l.filter((x) => x.key !== f.key))}
                  className="absolute -right-1.5 -top-1.5 rounded-full bg-fg p-0.5 text-bg"
                  aria-label={`Remove ${f.filename}`}
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}
        {replyTo && <div role="status" className="mx-3 mb-1 flex min-w-0 items-start gap-2 border-l-2 border-accent pl-3 text-sm">
          <div className="min-w-0 flex-1"><p className="font-medium">Replying to {replyTo.author}</p><p className="line-clamp-2 whitespace-pre-wrap break-words text-muted">{replyTo.excerpt}</p></div>
          <button type="button" onClick={onCancelReply} aria-label="Cancel reply" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg hover:bg-hover"><X className="h-4 w-4" /></button>
        </div>}
        <textarea
          ref={taRef}
          rows={1}
          value={text}
          disabled={disabled}
          onChange={(e) => { setText(e.target.value); setMenuIndex(0); setMenuDismissed(false); setMentionIndex(0); setMentionDismissed(false); }}
          onPaste={(e) => {
            const pasted = Array.from(e.clipboardData.files);
            if (pasted.length && !hasPastedText(e.clipboardData, pasted)) {
              e.preventDefault();
              upload(pasted);
            }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if ((e.ctrlKey || e.metaKey) && e.key === "/" && commandButtonRef.current) {
              e.preventDefault();
              commandChosen.current = false;
              setCommandMenuOpen(true);
              return;
            }
            if (mentionOptions.length && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
              if (e.key === "Escape") { e.preventDefault(); setMentionDismissed(true); return; }
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault(); setMentionIndex((selectedMention + (e.key === "ArrowDown" ? 1 : -1) + mentionOptions.length) % mentionOptions.length); return;
              }
              if (e.key === "Tab" || e.key === "Enter") { e.preventDefault(); insertMention(mentionOptions[selectedMention].name); return; }
            }
            if ((commandMatches.length || skillMatches.length) && e.key === "Escape") {
              e.preventDefault();
              setMenuDismissed(true);
              return;
            }
            if (commandMatches.length && !e.shiftKey) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault(); setMenuIndex((selectedIndex + (e.key === "ArrowDown" ? 1 : -1) + commandMatches.length) % commandMatches.length); return;
              }
              // A bare "/model" opens the picker instead of sending; the picker shows what is requested and what is allowed.
              const bareModel = e.key === "Enter" && /^\/(?:hermes\s+)?model$/i.test(text.trim());
              if (e.key === "Tab" || bareModel || (e.key === "Enter" && commandMatches[selectedIndex].value !== text.trim())) {
                if (bareModel) { e.preventDefault(); insertCommand(/^\/hermes\s/i.test(text) ? "/hermes model" : "/model"); return; }
                e.preventDefault(); insertCommand(commandMatches[selectedIndex].value); return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (mentionOptions.length === 1 && mentionQuery) insertMention(mentionOptions[0].name);
              else submit();
            } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d" && canDictate) {
              e.preventDefault();
              toggleDictation();
            }
          }}
          placeholder={placeholder}
          className="block max-h-60 w-full resize-none bg-transparent px-3 py-2 text-base outline-none placeholder:text-muted"
          aria-label="Message"
          role={hermesCommands || mentions.length ? "combobox" : undefined}
          aria-autocomplete={hermesCommands || mentions.length ? "list" : undefined}
          aria-expanded={hermesCommands || mentions.length ? !!(commandMatches.length || mentionOptions.length) : undefined}
          aria-controls={mentionOptions.length ? mentionMenuId : commandMatches.length ? "hermes-command-options" : undefined}
          aria-activedescendant={mentionOptions.length ? `${mentionMenuId}-${selectedMention}` : commandMatches.length ? `hermes-command-${selectedIndex}` : undefined}
        />
        <div className="flex items-center justify-between px-1 pt-1">
          <div className="flex items-center gap-0.5">
          <Menu>
            <MenuTrigger asChild>
              <button className="flex h-9 w-9 items-center justify-center rounded-full text-fg hover:bg-hover" aria-label="Add files">
                <Plus className="h-5 w-5" />
              </button>
            </MenuTrigger>
            <MenuContent side="top" align="start">
              <MenuItem onSelect={() => fileRef.current?.click()}>
                <Paperclip /> Add photos & files
              </MenuItem>
            </MenuContent>
          </Menu>
          {tools}
          {commands && (
            <Menu open={commandMenuOpen} onOpenChange={(open) => {
              setCommandMenuOpen(open);
              if (open) { commandChosen.current = false; return; }
              // Escape or a click outside returns focus to the button; a choice continues in the message box.
              requestAnimationFrame(() => (commandChosen.current ? taRef.current : commandButtonRef.current)?.focus());
            }}>
              <Tip label="Commands (Ctrl/⌘ /)" side="top">
                <MenuTrigger asChild>
                  <button ref={commandButtonRef} type="button" disabled={disabled} aria-label="Commands" aria-keyshortcuts="Control+/ Meta+/"
                    className="flex h-9 min-w-9 items-center justify-center gap-1.5 rounded-full px-2 text-sm text-muted hover:bg-hover hover:text-fg disabled:opacity-40">
                    <span aria-hidden className="font-mono text-lg font-semibold leading-none">/</span>
                    <span className="hidden @min-[27rem]/chat-pane:inline">Commands</span>
                  </button>
                </MenuTrigger>
              </Tip>
              <MenuContent side="top" align="start" className="max-h-[min(20rem,var(--radix-dropdown-menu-content-available-height))] w-[min(26rem,calc(100vw-2rem))] overflow-y-auto overscroll-contain">
                {commandGroups.length ? commandGroups.map(({ group, items }) => (
                  <div key={group} role="group" aria-label={group}>
                    <MenuLabel>{group === "Skills" ? "Skills for this bot" : hermesCommands ? "Hermes controls" : "Commands"}</MenuLabel>
                    {items.map((c) => (
                      <MenuItem key={c.value} onSelect={() => chooseCommand(c.value)} className="items-start" data-testid="composer-command">
                        {group === "Skills" ? <Sparkles className="mt-0.5 shrink-0 text-accent" /> : null}
                        <span className="min-w-0">
                          <span className="font-mono">{c.value}</span>{c.args && <span className="ml-1 font-mono text-xs text-subtle">{c.args}</span>}
                          <span className="block text-xs text-muted">{c.description}</span>
                        </span>
                      </MenuItem>
                    ))}
                  </div>
                )) : (
                  <p role="status" className="max-w-xs px-2.5 py-2 text-sm text-muted">No commands are available in this chat. Bots can offer skills here, and Hermes bots offer chat controls.</p>
                )}
                <p className="mt-1 border-t border-border px-2.5 py-2 text-xs text-muted empty:hidden">
                  {commandGroups.length ? "Choose a command to add it to your draft. Press Enter to send." : ""}
                  {hermesCommands ? ` ${hermesCommands.discoveryNote}` : ""}
                </p>
              </MenuContent>
            </Menu>
          )}
          </div>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) upload(e.target.files);
              e.target.value = "";
            }}
          />
          <div className="flex items-center gap-1.5">
            {canDictate && (
              <Tip label={listening ? "Stop dictation" : "Dictate (Ctrl/⌘ D)"}>
                <button
                  onClick={toggleDictation}
                  disabled={voiceActive}
                  className={cn("flex h-9 w-9 items-center justify-center rounded-full hover:bg-hover disabled:opacity-40", listening && "animate-pulse bg-danger/15 text-danger")}
                  aria-label={listening ? "Stop dictation" : "Start voice input"}
                >
                  <Mic className="h-5 w-5" />
                </button>
              </Tip>
            )}
            {busy && !hasContent ? (
              <button onClick={onStop} disabled={stopping} className="flex h-9 w-9 items-center justify-center rounded-full bg-fg text-bg disabled:opacity-50" aria-label={stopping ? "Stopping reply" : "Stop generating"}>
                {stopping ? <Loader2 className="h-4 w-4 animate-spin" /> : <Square className="h-3.5 w-3.5 fill-current" />}
              </button>
            ) : (
              <button
                ref={sendRef}
                onClick={() => void submit()}
                disabled={!canSend}
                className="flex h-9 w-9 items-center justify-center rounded-full bg-fg text-bg transition-opacity disabled:opacity-30"
                style={tint ? { background: tint.bg, color: tint.fg } : undefined}
                aria-label={busy ? "Stop and send" : "Send message"}
                title={busy ? "Stop the current reply and send this instead" : undefined}
              >
                {submitting ? <Loader2 className="h-5 w-5 animate-spin" /> : <ArrowUp className="h-5 w-5" />}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
