"use client";
import { AppActionChatTransport } from "@/lib/chat/app-action-transport";
import { HermesNativeControls } from "./hermes-native-controls";
import { HermesTeamChatControls } from "./hermes-team-chat-controls";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { indexMessageBranches } from "@/lib/chat/branches";
import { chatSendFetch } from "@/lib/chat/send-fetch";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import { isToolUIPart, lastAssistantMessageIsCompleteWithApprovalResponses } from "ai";
import { toast } from "sonner";
import { ArrowDown, Eye, Menu as MenuIcon, Monitor, PanelRightClose, PanelRightOpen, SquarePen } from "lucide-react";
import { grantToolForBot, setConversationLeaf, setMessageFeedback } from "@/app/(chat)/actions";
import type { PortalUIMessage } from "@/lib/chat/store";
import { replyAddress, replyContext, type ReplyContext } from "@/lib/chat/reply";
import { newId } from "@/lib/ids";
import { NativeSearchControl } from "./native-search-control";
import type { NativeSearchMode } from "@/lib/native-search-policy";
import { VoiceControl } from "./voice-control";
import { Composer, type ComposerFocusState, type ComposerHandle, type UploadedFile } from "./composer";
import { AssistantMessage, hasContent, UserMessage, type BranchInfo } from "./message";
import { DelegatedApprovals } from "./delegated-approvals";
import { ShareButton } from "./share-dialog";
import { useShell } from "./shell-context";
import { SpendingHealth } from "./spending-health";
import { TargetPicker } from "./target-picker";
import type { TargetOption } from "./types";
import { BotAvatar, bubbleTint, type BlobState } from "@/components/bots/bot-avatar";
import { GroupHeader, GroupMembers } from "@/components/chat/group-header";
import { previewLine } from "@/lib/chat/preview";
import { cn } from "@/lib/utils";
import { formatDuration, needsAction, useElapsed } from "./steps";
import { BotSidePanel } from "@/components/bots/bot-side-panel";
import { BotChatNavigation } from "./bot-chat-navigation";
import { parseHermesInput, type CommandResult, type HermesCommandCatalog } from "@/lib/chat/hermes-commands";
import { SessionYoloStatus } from "./session-yolo-status";
import { buildCommandRequest, composerCommands } from "@/lib/chat/composer-commands";
import { CommandResultCard } from "./command-result";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Tip } from "@/components/ui/tooltip";
import { PetChatActivity } from "@/components/pets/pet-context";
import { WorkspaceBrowser, useWorkspaceAccess, type WorkspaceCommandHistory } from "./workspace-browser";
import { AgentBrowserViewer } from "./agent-browser-viewer";
import { ComputerViewer } from "./computer-viewer";
import { artifactPath } from "@/lib/chat/workspace-artifacts";
import { WorkspaceFileContext } from "./workspace-context";
import { hasPendingAsyncTasks } from "@/lib/delegation/policy";
import type { ConversationSnapshot } from "@/lib/chat/snapshot";
import styles from "./chat.module.css";

export type TreeRow = {
  id: string;
  parentId: string | null;
  createdAt: number;
  feedback: 1 | -1 | null;
  message: PortalUIMessage;
};

type RequestAdmission = {
  kind: "message" | "approval" | "regenerate" | "appAction";
  responseReceived: boolean;
  succeeded: boolean;
  messageId?: string;
  groupReplyUnsaved?: boolean;
  body?: Record<string, unknown>;
};

function pathTo(rows: Map<string, TreeRow>, leafId: string | null): TreeRow[] {
  const out: TreeRow[] = [];
  let cur = leafId ? rows.get(leafId) : undefined;
  while (cur) {
    out.push(cur);
    cur = cur.parentId ? rows.get(cur.parentId) : undefined;
  }
  return out.reverse();
}

const nowMs = () => Date.now();

/** Openers for a plain new chat. They only fill the composer, so the person finishes the sentence before sending. */
const HOME_SUGGESTIONS = [
  { label: "Draft an email", text: "Help me draft an email about " },
  { label: "Summarize text", text: "Summarize this and list the action items:\n" },
  { label: "Explain a topic", text: "Explain in plain language: " },
  { label: "Plan a project", text: "Help me plan the steps and timeline for " },
];

export function Chat({
  conversationId: givenId,
  isNew,
  target: initialTarget,
  initialRows,
  initialLeafId,
  skills,
  embedded,
  resume,
  isBotHome = false,
  unavailable = false,
  unavailableReason,
}: {
  embedded?: boolean;
  /** A reply is in progress on the server (after a reload): replay it and follow it to the end. */
  resume?: boolean;
  /** omitted for a brand-new chat: the id is generated in the browser */
  conversationId?: string;
  isNew: boolean;
  isBotHome?: boolean;
  unavailable?: boolean;
  unavailableReason?: string;
  target: TargetOption | null;
  initialRows: TreeRow[];
  initialLeafId: string | null;
  skills?: { slug: string; name: string; description: string }[];
}) {
  const router = useRouter();
  const [conversationId] = useState(() => givenId ?? newId());
  const { user, branding, upsertConversation, setMobileOpen, apps, bots, setBotLive, setChatStatus, serverBots } = useShell();
  const [target, setTarget] = useState<TargetOption | null>(initialTarget);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [workspaceFileRequest, setWorkspaceFileRequest] = useState<{ path: string; id: number }>();
  const workspaceToggleRef = useRef<HTMLButtonElement>(null);
  const browserToggleRef = useRef<HTMLButtonElement>(null);
  const workspaceAllowed = useWorkspaceAccess(!embedded && !target?.hermes && !target?.hermesTeam);
  const closeWorkspace = useCallback(() => { setWorkspaceOpen(false); workspaceToggleRef.current?.focus(); }, []);
  const closeBrowser = useCallback(() => { setBrowserOpen(false); browserToggleRef.current?.focus(); }, []);
  const [voiceActive, setVoiceActive] = useState(false);
  const [started, setStarted] = useState(!isNew);
  const [persisted, setPersisted] = useState(!isNew);
  const retryController = useRef<AbortController | null>(null);
  const [checkingRetry, setCheckingRetry] = useState(false);
  const appConfirmationInFlight = useRef(false);
  const [confirmingAppAction, setConfirmingAppAction] = useState(false);
  useEffect(() => () => retryController.current?.abort(), []);
  const [stopState, setStopState] = useState<"idle" | "pending" | "unconfirmed">("idle");
  const stopAttempt = useRef<Promise<boolean> | null>(null);
  const stopController = useRef<AbortController | null>(null);
  const stopTarget = useRef<{ message: PortalUIMessage | undefined; pendingAdmission: boolean; admission: RequestAdmission | null } | null>(null);
  useEffect(() => () => { const controller = stopController.current; stopController.current = null; controller?.abort(); }, []);
  const [nativeSearchMode, setNativeSearchMode] = useState<NativeSearchMode | null>(null);
  const [searchPending, setSearchPending] = useState(true);
  const searchPendingRef = useRef(true);
  const searchChanged = useCallback((mode: NativeSearchMode | null, pending: boolean) => {
    searchPendingRef.current = pending;
    setNativeSearchMode(mode); setSearchPending(pending);
  }, []);
  // Deliberately visit-local: every chat mount/reload starts collapsed. Opening
  // details never writes a preference or remounts the conversation/composer.
  const [detailsView, setDetailsView] = useState<"desktop" | "mobile" | null>(null);
  const openWorkspaceFile = useCallback((value: string) => {
    const path = artifactPath(value);
    if (!path) return;
    setDetailsView(null); setBrowserOpen(false); setWorkspaceOpen(true); setWorkspaceFileRequest({ path, id: Date.now() });
  }, []);
  const detailsId = useId();
  const detailsToggleRef = useRef<HTMLButtonElement>(null);
  const detailsFocusRef = useRef<HTMLElement | null>(null);
  const detailsLabel = detailsView ? "Hide bot details" : "Show bot details";
  const controlledDetailsId = detailsView === "mobile" ? `${detailsId}-mobile` : detailsId;
  const openDetails = () => setDetailsView(window.matchMedia("(min-width: 1024px)").matches ? "desktop" : "mobile");
  const closeDetails = () => {
    setDetailsView(null);
    detailsToggleRef.current?.focus();
  };
  useEffect(() => {
    const layout = window.matchMedia("(min-width: 1024px)");
    const closeOnLayoutChange = () => {
      // A CSS-hidden panel must never retain keyboard focus. Close the old view
      // instead of opening an unsolicited modal when the screen gets smaller.
      const focusedDetails = detailsFocusRef.current;
      const restoreFocus = focusedDetails === document.activeElement;
      setDetailsView(null);
      // React focus events include portaled dialogs (pet settings, routines).
      // Wait until they unmount so their focus trap cannot intercept restoration.
      if (restoreFocus) requestAnimationFrame(() => {
        if (!focusedDetails?.isConnected) detailsToggleRef.current?.focus();
      });
    };
    layout.addEventListener("change", closeOnLayoutChange);
    return () => layout.removeEventListener("change", closeOnLayoutChange);
  }, []);
  const composerRef = useRef<ComposerHandle>(null);
  const composerFocusState = useRef<ComposerFocusState>({ restore: false, initialized: false });
  const commandScope = `${conversationId}:${target?.kind}:${target?.id}`;
  const [commandOutput, setCommandOutput] = useState<{ scope: string; result: CommandResult } | null>(null);
  const [catalogState, setCatalogState] = useState<{ scope: string; version: number; value: HermesCommandCatalog | null; error?: boolean } | null>(null);
  const [catalogVersion, setCatalogVersion] = useState(0);
  const scopedCatalog = catalogState?.scope === commandScope ? catalogState : null;
  const catalog = scopedCatalog?.version === catalogVersion && !scopedCatalog.error ? scopedCatalog.value : null;
  const commandAttempt = useRef<{ scope: string; text: string; nextId: string } | null>(null);
  const commandRevisions = useRef(new Map<string, number>());
  const hermes = target?.hermes === true && target.kind !== "group";

  useEffect(() => {
    if (!hermes) return;
    const refresh = () => setCatalogVersion(v => v + 1);
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener("focus", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [hermes, commandScope]);

  useEffect(() => {
    if (!hermes) return;
    const ac = new AbortController();
    const query = new URLSearchParams({ conversationId });
    if (target?.kind === "app") query.set("appId", target.id);
    if (target?.kind === "bot") query.set("botId", target.id);
    void fetch(`/api/chat/commands?${query}`, { signal: ac.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Discovery unavailable");
        const value = await response.json() as HermesCommandCatalog;
        if (!ac.signal.aborted) {
          if (value.backend === "hermes") commandRevisions.current.set(commandScope, Math.max(commandRevisions.current.get(commandScope) ?? 0, value.revision));
          setCatalogState({ scope: commandScope, version: catalogVersion, value: value.backend === "hermes" ? value : null });
        }
      }).catch(() => {
        // Keep the last known command list for this chat without reusing stale model or approval state.
        if (!ac.signal.aborted) setCatalogState(previous => ({
          scope: commandScope, version: catalogVersion, error: true,
          value: previous?.scope === commandScope ? previous.value : null,
        }));
      });
    return () => ac.abort();
  }, [hermes, conversationId, target?.kind, target?.id, commandScope, catalogVersion]);

  const composerCommandList = target ? composerCommands({
    kind: target.kind, hermes, embedded, skills, catalogCommands: scopedCatalog?.value?.commands,
  }) : undefined;
  const hermesCommands = hermes ? {
    models: catalog?.models.available ? catalog.models.items : [],
    routes: catalog?.modelRoutes ?? [],
    requested: catalog?.requestedModel ?? null,
    discoveryNote: !catalog ? (scopedCatalog?.error ? "Discovery unavailable. Local controls still work." : "Checking Hermes capabilities… Local controls are ready.")
      : catalog.capabilityWarning ?? (!composerCommandList?.some(c => c.value === "/skills") ? ""
        : !catalog.skills.available ? "Skills discovery unavailable. Use /skills for details." : "Use /skills to browse skills. Native invocation is unavailable."),
  } : undefined;
  const commandResult = commandOutput?.scope === commandScope ? commandOutput.result : null;
  const voiceTarget = target?.kind === "app" ? { appId: target.id, ...(started ? { conversationId } : {}) }
    : target?.kind === "bot" ? { botId: target.id, ...(started ? { conversationId } : {}) } : undefined;

  // Messages from other branches (edits / regenerations). useChat only holds the visible path; the
  // full tree is derived from both, so nothing is lost when the visible path changes.
  const [stored, setStored] = useState(() => new Map<string, TreeRow>(initialRows.map((r) => [r.id, r])));
  const [replyState, setReplyState] = useState<{ conversationId: string; context: ReplyContext } | null>(null);
  const restoreReply = useCallback((context?: ReplyContext) => setReplyState(context ? { conversationId, context } : null), [conversationId]);
  const [initialPath] = useState(() => pathTo(stored, initialLeafId).map((r) => r.message));
  const [feedback, setFeedback] = useState<Record<string, 1 | -1 | null>>(() =>
    Object.fromEntries(initialRows.map((r) => [r.id, r.feedback])),
  );
  const requestAdmission = useRef<RequestAdmission | null>(null);
  const [failedAdmission, setFailedAdmission] = useState<RequestAdmission | null>(null);
  const rejectedSubmissionId = useRef<string | null>(null);

  const transport = useMemo(
    () =>
      new AppActionChatTransport({
        api: "/api/chat",
        fetch: async (input, init) => {
          const admission = init?.method?.toUpperCase() === "POST" ? requestAdmission.current : null;
          const response = await chatSendFetch(() => { if (!isNew && target?.kind === "bot") router.refresh(); })(input, init);
          if (admission) {
            admission.responseReceived = true;
            admission.succeeded = response.ok;
            if (response.ok) setPersisted(true);
          }
          return response;
        },
        // appId/botId arrive per request (see targetBody) and only matter for a brand-new conversation.
        prepareSendMessagesRequest: ({ messages, trigger, body }) => {
          const base = { ...body, conversationId };
          const last = messages[messages.length - 1];
          if (body?.appAction) {
            requestAdmission.current = { kind: "appAction", responseReceived: false, succeeded: false, body };
            return { body: base };
          }
          requestAdmission.current = {
            kind: trigger === "regenerate-message" ? "regenerate" : last?.role === "assistant" ? "approval" : "message",
            responseReceived: false, succeeded: false, messageId: last?.id, body,
          };
          if (trigger === "regenerate-message") {
            return { body: { ...base, regenerate: true, parentId: last?.id } };
          }
          if (last?.role === "assistant") {
            return { body: { ...base, message: { id: last.id, role: last.role, parts: last.parts } } };
          }
          return {
            body: {
              ...base,
              message: { id: last.id, role: last.role, parts: last.parts },
              replyTo: last.metadata?.replyTo ? { messageId: last.metadata.replyTo.messageId, speakerIndex: last.metadata.replyTo.speakerIndex } : undefined,
              parentId: messages.length > 1 ? messages[messages.length - 2].id : null,
            },
          };
        },
      }),
    [conversationId, router, isNew, target?.kind],
  );

  // Resume is decided once, on mount: a later server re-render (revalidatePath from a sidebar action) may flip the prop
  // while this instance's own stream is still running, which must not start a second stream.
  const [resumeOnMount] = useState(resume);
  const { messages, setMessages, sendMessage, regenerate, stop, resumeStream, status, addToolApprovalResponse, error, clearError } = useChat<PortalUIMessage>({
    id: conversationId,
    messages: initialPath,
    resume: resumeOnMount,
    transport,
    generateId: () => newId(),
    sendAutomaticallyWhen: (options) => !unavailable && !searchPendingRef.current && !stopTarget.current && lastAssistantMessageIsCompleteWithApprovalResponses(options),
    onData: (part) => {
      if (part.type === "data-title") {
        upsertConversation({ id: conversationId, title: (part.data as { title: string }).title });
      } else if (part.type === "data-notice") {
        toast.warning((part.data as { message: string }).message);
      } else if (part.type === "data-group-reply-unsaved") {
        const admission = requestAdmission.current;
        if (admission && admission.messageId === (part.data as { promptId: string }).promptId) {
          admission.groupReplyUnsaved = true;
        }
      }
    },
    onFinish: () => upsertConversation({ id: conversationId, updatedAt: new Date().toISOString() }),
    onError: (err) => {
      setFailedAdmission(requestAdmission.current);
      let msg = err.message;
      try {
        const detail = JSON.parse(err.message);
        if (detail.savedConversationId === conversationId && detail.unsavedMessageId === requestAdmission.current?.messageId) {
          setPersisted(true);
        }
        msg = detail.error ?? msg;
      } catch {}
      toast.error(msg || "Something went wrong");
    },
  });

  // A confirmed delegation output means its child already exists. Refresh recents as soon as it arrives;
  // shell polling also discovers work created in other tabs and recovers disconnected streams.
  const taskChanges = messages.flatMap(m => m.parts.flatMap(part => {
    if (!("output" in part) || !part.output || typeof part.output !== "object" || !("taskId" in part.output)) return [];
    const output = part.output as { taskId?: string; status?: string };
    return typeof output.taskId === "string" ? [`${output.taskId}:${output.status}`] : [];
  })).join("|");
  useEffect(() => { if (taskChanges) window.dispatchEvent(new Event("recent-tasks-changed")); }, [taskChanges]);

  // Recover the exact unsaved draft or the server's current state of a rejected approval submission.
  const submittedDraft = useRef<{ messageId: string; text: string; mention: string | null } | null>(null);
  const editedPath = useRef<{ messageId: string; messages: PortalUIMessage[] } | null>(null);
  const rejectedDraft = useRef<{ messageId: string; text: string; files: UploadedFile[]; reply?: ReplyContext; mention: string | null } | null>(null);
  useEffect(() => {
    if (!error) return;
    let body: { unsavedMessageId?: unknown; approvalState?: { messageId?: unknown; parts?: PortalUIMessage["parts"] } } | null = null;
    try {
      body = JSON.parse(error.message);
    } catch {}
    const last = messages.at(-1);
    if (last?.role === "user" && body?.unsavedMessageId === last.id) {
      rejectedSubmissionId.current = last.id;
      // A literal slash message has already been unescaped in the transcript. Restore the composer input.
      const draft = submittedDraft.current?.messageId === last.id ? submittedDraft.current : null;
      rejectedDraft.current = { messageId: last.id, text: draft?.text ?? last.parts.map((p) => (p.type === "text" ? p.text : "")).join(""),
        files: last.parts.flatMap(part => part.type === "file" ? [{ id: part.url, url: part.url, filename: part.filename ?? "Attachment", mediaType: part.mediaType }] : []),
        reply: last.metadata?.replyTo, mention: draft?.mention ?? null };
      // Nothing replaced the edited message, so its original and the replies after it are still current.
      setMessages(editedPath.current?.messageId === last.id ? editedPath.current.messages : messages.slice(0, -1));
    } else if (last?.role === "assistant" && body?.approvalState?.messageId === last.id && Array.isArray(body.approvalState.parts)) {
      setMessages([...messages.slice(0, -1), { ...last, parts: body.approvalState.parts }]);
    } else return;
    clearError();
  }, [error, messages, setMessages, clearError]);

  // Restore only after removing the unsaved message. Keep the complete rejected submission
  // alongside any newer text or files the user added while admission was in flight.
  useEffect(() => {
    const draft = rejectedDraft.current;
    if (!draft || messages.some((m) => m.id === draft.messageId)) return;
    const ownedMention = draft.mention && draft.text === draft.mention.trimEnd() ? draft.text : draft.mention;
    composerRef.current?.restoreDraft(draft.text, draft.files, ownedMention ?? null);
    restoreReply(draft.reply);
    rejectedDraft.current = null;
  }, [messages, restoreReply]);

  const tree = useMemo(() => {
    const t = new Map(stored);
    messages.forEach((m, i) => {
      const existing = stored.get(m.id);
      t.set(m.id, {
        id: m.id,
        parentId: i > 0 ? messages[i - 1].id : null,
        createdAt: existing?.createdAt ?? m.metadata?.createdAt ?? Number.MAX_SAFE_INTEGER,
        feedback: existing?.feedback ?? null,
        message: m,
      });
    });
    return t;
  }, [stored, messages]);

  /** Remember the current path before replacing it (branch switch, edit, regenerate). */
  const keepCurrentBranch = () => setStored(tree);

  const branches = useMemo(() => indexMessageBranches(tree.values()), [tree]);
  // For a failed save, check the original prompt before retrying, even if the
  // unsaved reply is visible. Ordinary partial replies keep their usual actions.
  const unsavedGroupReply = status === "error" && target?.kind === "group" && failedAdmission?.groupReplyUnsaved;
  const failedMessage = messages.at(unsavedGroupReply && messages.at(-1)?.role === "assistant" ? -2 : -1);
  const retryAdmission = status === "error" && failedAdmission && (failedAdmission.kind === "message" || unsavedGroupReply) &&
    failedMessage?.role === "user" && failedMessage.id === failedAdmission.messageId ? failedAdmission : null;
  const savedGroupPrompt = status === "ready" && target?.kind === "group" && failedMessage?.role === "user"
    && stored.has(failedMessage.id) && !branches.siblings(failedMessage.id).some(child => tree.get(child.id)?.message.role === "assistant");

  const streamingBusy = status === "submitted" || status === "streaming";
  const voiceSyncVersion = useRef(0);
  const chatStreamingRef = useRef(streamingBusy);
  useEffect(() => { chatStreamingRef.current = streamingBusy; }, [streamingBusy]);
  const awaitingTasks = hasPendingAsyncTasks(messages.at(-1));
  const busy = streamingBusy || confirmingAppAction || awaitingTasks || stopState !== "idle";
  const streamStatusRef = useRef(status);
  useEffect(() => { streamStatusRef.current = status; }, [status]);

  // A task wait has no open worker or HTTP stream. Resume only the committed next segment.
  useEffect(() => {
    if (!awaitingTasks || streamingBusy) return;
    let alive = true, pending = false;
    const tick = async () => {
      if (!alive || pending || document.hidden) return;
      pending = true;
      try {
        const response = await fetch(`/api/chat/${conversationId}`, { cache: "no-store" });
        if (!response.ok) return;
        const next = await response.json() as ConversationSnapshot;
        if (!alive || next.run?.status === "waiting_tasks") return;
        if (next.resume && (next.run?.status === "queued" || next.run?.status === "running")) await resumeStream();
        else {
          const rows = new Map(next.initialRows.map(r => [r.id, r]));
          setStored(rows);
          setMessages(pathTo(rows, next.initialLeafId).map(r => r.message));
        }
      } finally { pending = false; }
    };
    const timer = setInterval(() => void tick().catch(() => {}), 2000);
    window.addEventListener("focus", tick);
    void tick().catch(() => {});
    return () => { alive = false; clearInterval(timer); window.removeEventListener("focus", tick); };
  }, [awaitingTasks, streamingBusy, conversationId, resumeStream, setMessages]);

  // What the bot is doing right now, for its avatar, the header and the sidebar (Grok Bot shows state, not typing dots).
  const lastMessage = messages.at(-1);
  const liveReply = busy && lastMessage?.role === "assistant" ? lastMessage : null;
  const toolRunning = !!liveReply?.parts.some((p) => isToolUIPart(p) && ["input-streaming", "input-available", "approval-responded"].includes(p.state));
  const workspaceRunning = !!liveReply?.parts.some((p) => isToolUIPart(p) && p.type.startsWith("tool-workspace_") && ["input-streaming", "input-available", "approval-responded"].includes(p.state));
  const workspaceHistory = useMemo<WorkspaceCommandHistory>(() => messages.flatMap(message => message.parts.flatMap(part => {
    if (!isToolUIPart(part) || part.type !== "tool-workspace_bash" || !part.output) return [];
    const input = part.input as { command?: unknown } | undefined;
    const output = part.output as { stdout?: unknown; stderr?: unknown; status?: string };
    return typeof input?.command === "string" ? [{ id: part.toolCallId, command: input.command, output: [output.stdout, output.stderr].filter(value => typeof value === "string").join("\n"), running: output.status === "running" }] : [];
  })), [messages]);
  const workspaceRevision = messages.flatMap(message => message.parts).filter(part => isToolUIPart(part) && part.type.startsWith("tool-workspace_") && part.state === "output-available").length;
  useEffect(() => { if (workspaceRevision) window.dispatchEvent(new Event("workspace-files-changed")); }, [workspaceRevision]);
  const awaitingApproval = !busy && lastMessage?.role === "assistant" && lastMessage.parts.some(needsAction);
  const replyHasText = !!liveReply?.parts.some((p) => p.type === "text" && p.text);
  const botState: BlobState = awaitingApproval ? "waiting" : awaitingTasks ? "working" : !busy ? "idle" : toolRunning ? "working" : status === "submitted" || !replyHasText ? "thinking" : "working";
  const elapsed = useElapsed(liveReply?.metadata?.startedAt, toolRunning);

  /**
   * Stops the reply on the server (it runs in the background worker, so closing the stream alone doesn't). Only from
   * the Stop buttons: never on unmount, pagehide or beforeunload, since leaving the page must let the reply finish.
   */
  const lastMessageIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    lastMessageIdRef.current = messages.at(-1)?.id;
  }, [messages]);
  const stopReply = () => {
    if (stopAttempt.current) return stopAttempt.current;
    const attemptTarget = stopTarget.current ?? { message: messages.at(-1), pendingAdmission: status === "submitted", admission: requestAdmission.current };
    stopTarget.current = attemptTarget;
    const { message: requestedMessage, pendingAdmission, admission } = attemptTarget;
    const decisions = requestedMessage?.parts.filter(isToolUIPart).filter(part => part.state === "approval-responded") ?? [];
    const controller = new AbortController();
    stopController.current = controller;
    setStopState("pending");
    const attempt = (async () => {
      const timeout = setTimeout(() => controller.abort("Stop verification timed out"), 20_000);
      try {
        // Group work is owned by its HTTP request; direct replies outlive their stream.
        if (target?.kind === "group") {
          await stop();
        } else {
          const response = await fetch(`/api/chat/${conversationId}/stop`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ messageId: requestedMessage?.id }), signal: controller.signal,
          });
          const result = response.ok ? await response.json() as { cancelled?: number; signalled?: number } : {};
          const requested = Number.isInteger(result.cancelled) && Number.isInteger(result.signalled) &&
            result.cancelled! >= 0 && result.signalled! >= 0 && result.cancelled! + result.signalled! > 0;
          // Counts can describe an older run while a send is still admitting. Verify that our
          // submission exists and the conversation is no longer held before disconnecting or sending again.
          for (;;) {
            const current = await fetch(`/api/chat/${conversationId}`, { cache: "no-store", signal: controller.signal });
            const rejected = requestedMessage?.id === rejectedSubmissionId.current ||
              admission && admission.kind !== "message" && admission.responseReceived && !admission.succeeded && streamStatusRef.current !== "submitted";
            if (current.status === 404 && rejected) { await stop(); break; }
            if (!current.ok) throw new Error("Reply status is unavailable");
            const snapshot = await current.json() as ConversationSnapshot;
            const savedMessage = snapshot.initialRows.find(row => row.id === requestedMessage?.id)?.message;
            // Approval decisions and requeue commit together. Matching persisted decisions prove
            // admission even when a queued continuation is cancelled before its stream opens.
            const decisionsSaved = decisions.every(decision => savedMessage?.parts.some(part => isToolUIPart(part) &&
              part.toolCallId === decision.toolCallId && part.approval?.id === decision.approval.id &&
              "approved" in part.approval && part.approval.approved === decision.approval.approved));
            const admitted = admission?.succeeded || savedMessage && admission?.kind !== "regenerate" &&
              (!pendingAdmission || requestedMessage?.role === "user" || decisionsSaved);
            const active = snapshot.run && ["queued", "running", "waiting_tasks"].includes(snapshot.run.status);
            if ((admitted || rejected) && !active) {
              await stop();
              const rows = new Map(snapshot.initialRows.map(row => [row.id, row]));
              setStored(rows);
              setMessages(pathTo(rows, snapshot.initialLeafId).map(row => row.message));
              break;
            }
            if (!requested) throw new Error("No cancellation was confirmed");
            await new Promise(resolve => setTimeout(resolve, 500));
            controller.signal.throwIfAborted();
          }
        }
        controller.signal.throwIfAborted();
        stopTarget.current = null;
        setStopState("idle");
        return true;
      } catch {
        // Unmount aborts only this verification. It must never cancel a durable server run.
        if (stopController.current === controller) setStopState("unconfirmed");
        return false;
      } finally {
        clearTimeout(timeout);
        if (stopController.current === controller) stopController.current = null;
        stopAttempt.current = null;
      }
    })();
    stopAttempt.current = attempt;
    return attempt;
  };

  const branchInfo = useCallback(
    (m: PortalUIMessage, index: number): BranchInfo | undefined => {
      const parentId = index > 0 ? messages[index - 1].id : null;
      const siblings = branches.siblings(parentId);
      if (siblings.length < 2) return undefined;
      const idx = siblings.findIndex((s) => s.id === m.id);
      const go = (to: number) => {
        if (busy || retryAdmission) return;
        const leaf = branches.latestLeaf(siblings[to].id);
        setStored(tree);
        setReplyState(null);
        composerRef.current?.setReplyMention(null);
        setMessages(pathTo(tree, leaf).map((r) => r.message));
        void setConversationLeaf(conversationId, leaf).catch(() => {});
      };
      return { index: idx, total: siblings.length, onPrev: () => go(idx - 1), onNext: () => go(idx + 1) };
    },
    [messages, tree, branches, busy, retryAdmission, setMessages, conversationId],
  );

  function begin() {
    if (!started) {
      setStarted(true);
      if (!embedded) window.history.replaceState(null, "", `/c/${conversationId}`);
      upsertConversation({
        id: conversationId,
        title: "New chat",
        appId: target?.kind === "app" ? target.id : null,
        botId: target?.kind === "bot" ? target.id : null,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  async function syncVoiceConversation() {
    setPersisted(true);
    begin();
    if (streamingBusy) return;
    const version = ++voiceSyncVersion.current;
    const response = await fetch(`/api/chat/${conversationId}`, { cache: "no-store" });
    if (!response.ok) return;
    const snapshot = await response.json() as ConversationSnapshot;
    // A typed reply may have begun while this snapshot was in flight.
    if (chatStreamingRef.current || version !== voiceSyncVersion.current) return;
    const rows = new Map(snapshot.initialRows.map(row => [row.id, row]));
    setStored(rows);
    setMessages(pathTo(rows, snapshot.initialLeafId).map(row => row.message));
    if (snapshot.resume) void resumeStream();
    upsertConversation(snapshot.summary);
  }

  const targetBody = { nativeSearchMode, appId: target?.kind === "app" ? target.id : undefined, botId: target?.kind === "bot" ? target.id : undefined };
  const replyTo = replyState?.conversationId === conversationId && messages.some(message => message.id === replyState.context.messageId) ? replyState.context : null;
  function chooseReply(message: PortalUIMessage, speakerIndex?: number) {
    const context = replyContext(message, speakerIndex, target?.name ?? "Assistant");
    if (!context || unavailable || busy || searchPendingRef.current) return;
    const member = target?.kind === "group" && context.botId ? target.members?.find(member => member.id === context.botId) : undefined;
    if (target?.kind === "group" && context.botId && !member) {
      toast.error("This bot is no longer available in this group.");
      return;
    }
    const address = member ? replyAddress(member.id, target!.members ?? []) : null;
    if (member && !address) {
      toast.error("This bot needs a unique, non-reserved name before a reply can address it.");
      return;
    }
    setReplyState({ conversationId, context });
    composerRef.current?.setReplyMention(address);
  }

  function cancelReply() {
    setReplyState(null);
    composerRef.current?.setReplyMention(null);
  }

  // Redirect work in progress: sending while a reply streams stops it, then sends the new instruction.
  async function executeCommand(text: string, files: UploadedFile[]): Promise<boolean> {
    if (files.length) {
      setCommandOutput({ scope: commandScope, result: { title: "Command not sent", lines: ["Remove attachments before running a command. Your draft and files have been kept."] } });
      return false;
    }
    if (commandAttempt.current?.scope !== commandScope || commandAttempt.current.text !== text)
      commandAttempt.current = { scope: commandScope, text, nextId: newId() };
    try {
      const response = await fetch("/api/chat/commands", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildCommandRequest({ conversationId, ...targetBody, text, revision: commandRevisions.current.get(commandScope) ?? 0, newConversationId: commandAttempt.current.nextId, messageId: lastMessageIdRef.current })),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Command failed. Your draft has been kept.");
      setCommandOutput({ scope: commandScope, result });
      commandAttempt.current = null;
      if (result.conversationId) { setPersisted(true); begin(); }
      if (result.revision !== undefined) {
        commandRevisions.current.set(commandScope, Math.max(commandRevisions.current.get(commandScope) ?? 0, result.revision));
        setCatalogVersion((v) => v + 1);
      }
      if (result.refresh && started) {
        await stop();
        // Replay the server's closing chunks, including cancelled approval cards.
        void resumeStream();
      }
      if (typeof result.navigateTo === "string" && /^\/c\/[A-Za-z0-9_-]{8,64}$/.test(result.navigateTo)) { router.push(result.navigateTo); router.refresh(); }
      return true;
    } catch (err) {
      setCommandOutput({ scope: commandScope, result: { title: "Command not completed", lines: [err instanceof Error ? err.message : "Connection lost. Your draft has been kept; retry the command."] } });
      setCatalogVersion((v) => v + 1);
      return false;
    }
  }
  async function send(text: string, files: UploadedFile[], starter = false, selectedReply = replyTo, ownedMention = composerRef.current?.getReplyMention() ?? null): Promise<boolean> {
    if (searchPendingRef.current) return false;
    if (stopState !== "idle" || retryAdmission || retryController.current || appConfirmationInFlight.current) return false;
    if (!target || unavailable) { toast.error("Pick a model or bot first"); return false; }
    const parsed = parseHermesInput(text);
    const localFresh = target.kind === "bot" && parsed.kind === "command" && ["new", "reset"].includes(parsed.name);
    const input = hermes || localFresh ? parsed : { kind: "text" as const, text: target.kind === "bot" && parsed.kind === "text" && parsed.literal ? parsed.text : text, literal: false };
    if (input.kind === "command") return executeCommand(text, files);
    if (busy && !(await stopReply())) return false;
    begin();
    followIfAtBottom();
    const messageId = newId();
    // A rejected starter is offered again by its own button. Keep it out of the draft typed beside it.
    submittedDraft.current = { messageId, text: starter ? "" : text, mention: ownedMention };
    sendMessage(
      {
        id: messageId,
        parts: [...files.map((f) => ({ type: "file" as const, mediaType: f.mediaType, filename: f.filename, url: f.url })), ...(input.text ? [{ type: "text" as const, text: input.text }] : [])],
        metadata: { createdAt: nowMs(), ...(selectedReply ? { replyTo: selectedReply } : {}) },
      } as Parameters<typeof sendMessage>[0],
      { body: { ...targetBody, literalSlash: input.literal } },
    );
    setReplyState(null);
    return true;
  }

  const appResults = useRef<{ instanceId: string; actionId: string }[]>([]);
  const appActionsSeen = useRef(new Set<string>());
  const [, refreshAppResults] = useState(0);
  // resumeStream waits for headers before setting submitted. Lock the composer
  // and the queue during that gap, including when a user retries an action.
  const confirmAppAction = useCallback(async (body: Record<string, unknown>) => {
    if (appConfirmationInFlight.current) return;
    appConfirmationInFlight.current = true;
    setConfirmingAppAction(true);
    try {
      await resumeStream({ body });
    } finally {
      appConfirmationInFlight.current = false;
      setConfirmingAppAction(false);
    }
  }, [resumeStream]);
  useEffect(() => {
    const receive = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.conversationId !== conversationId || typeof detail.actionId !== "string" || typeof detail.instanceId !== 'string' || appActionsSeen.current.has(detail.actionId)) return;
      appActionsSeen.current.add(detail.actionId);
      appResults.current.push({ instanceId: detail.instanceId, actionId: detail.actionId });
      refreshAppResults(v => v + 1);
    };
    window.addEventListener("mcp-app-action", receive);
    return () => window.removeEventListener("mcp-app-action", receive);
  }, [conversationId]);
  useEffect(() => {
    if (status === "ready" && lastMessage?.role === "assistant" && !busy && !awaitingApproval && !unavailable &&
        !searchPendingRef.current && !checkingRetry && !retryController.current && !appConfirmationInFlight.current && appResults.current.length) {
      void confirmAppAction({ parentId: lastMessage.id, appAction: appResults.current.shift()! });
    }
  });

  async function retryReply() {
    if (retryController.current || searchPendingRef.current || stopTarget.current) return;
    // A write has already happened. Only replay its idempotent confirmation.
    if (status === "error" && failedAdmission?.kind === "appAction") {
      if (failedAdmission.body) await confirmAppAction(failedAdmission.body);
      return;
    }
    if ((!retryAdmission && !savedGroupPrompt) || !failedMessage) {
      cancelReply();
      await regenerate({ body: targetBody });
      return;
    }

    // A disconnected POST might already have committed. Check the server before deciding
    // whether to reattach to the saved turn or repeat the exact same message identity.
    const requestBody = retryAdmission?.body ?? targetBody;
    const controller = new AbortController();
    retryController.current = controller;
    setCheckingRetry(true);
    try {
      const response = await fetch(`/api/chat/${conversationId}`, { cache: "no-store", signal: controller.signal });
      if (!response.ok && !(isNew && response.status === 404)) throw new Error("Could not check whether your message was saved. Try again when connected.");
      const snapshot: ConversationSnapshot | null = response.ok ? await response.json() : null;
      if (controller.signal.aborted) return;
      if (snapshot) setPersisted(true);
      if (snapshot?.initialRows.some(row => row.id === failedMessage.id)) {
        const rows = new Map(snapshot.initialRows.map(row => [row.id, row]));
        const savedGroupReply = target?.kind === "group" && snapshot.initialLeafId === failedMessage.id
          ? snapshot.initialRows.findLast(row => row.parentId === failedMessage.id && row.message.role === "assistant")
          : undefined;
        setStored(rows);
        setMessages(pathTo(rows, savedGroupReply?.id ?? snapshot.initialLeafId).map(row => row.message));
        clearError();
        if (snapshot.resume) await resumeStream();
        else if (retryAdmission?.kind !== "regenerate" && !snapshot.run && !savedGroupReply && snapshot.initialLeafId === failedMessage.id) {
          if (target?.kind === "group") {
            // Group replies run inside the request. Ask the server to reclaim the prompt only if its owner has settled.
            await sendMessage({ ...failedMessage, messageId: failedMessage.id }, { body: { ...requestBody, recoverGroupReply: true } });
          } else {
            // Queue dispatch can fail after a direct prompt commits.
            await regenerate({ messageId: failedMessage.id, body: requestBody });
          }
        }
      } else if (retryAdmission && !unsavedGroupReply) {
        await sendMessage({ ...failedMessage, messageId: failedMessage.id }, { body: requestBody });
      } else {
        throw new Error("The saved group prompt changed. Reload this conversation.");
      }
    } catch (cause) {
      if (!controller.signal.aborted) toast.error(cause instanceof Error ? cause.message : "Could not check message status.");
    } finally {
      if (!controller.signal.aborted) setCheckingRetry(false);
      retryController.current = null;
    }
  }

  function editMessage(index: number, text: string) {
    if (searchPendingRef.current || busy || unavailable) return;
    const original = messages[index];
    const files = original.parts.filter((p) => p.type === "file");
    cancelReply();
    keepCurrentBranch();
    followIfAtBottom();
    const messageId = newId();
    editedPath.current = { messageId, messages };
    setMessages(messages.slice(0, index));
    sendMessage({ id: messageId, parts: [...files, { type: "text", text }], metadata: { createdAt: nowMs(), ...(original.metadata?.replyTo ? { replyTo: original.metadata.replyTo } : {}) } } as Parameters<typeof sendMessage>[0], {
      body: targetBody,
    });
  }

  // Auto-scroll like ChatGPT: stick to the bottom while the transcript grows, until the user scrolls up.
  const scrollRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const follow = useRef({ on: true, top: 0, clickedAt: -Infinity });
  function followIfAtBottom() { if (atBottom) follow.current.on = true; }
  /** Growth moves only the end of the transcript, so a smaller scrollTop short of the end means the user scrolled up. */
  const trackScroll = useCallback((el: HTMLElement) => {
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (gap < 2 || (el.scrollTop > follow.current.top && gap < 80)) follow.current.on = true;
    else if (el.scrollTop < follow.current.top) follow.current.on = false;
    follow.current.top = el.scrollTop;
    return gap < 80;
  }, []);
  const scrollToEnd = useCallback((el: HTMLElement) => {
    el.scrollTop = el.scrollHeight;
    follow.current.top = el.scrollTop;
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    trackScroll(el);
    if (follow.current.on) scrollToEnd(el);
  }, [messages, trackScroll, scrollToEnd]);
  const hasTranscript = messages.length > 0;
  useEffect(() => {
    const el = scrollRef.current;
    const transcript = transcriptRef.current;
    if (!hasTranscript || !el || !transcript) return;
    // Late content (highlighted code, images, a taller composer) changes the size without changing any message.
    const observer = new ResizeObserver(() => {
      const near = trackScroll(el);
      // Keep a section the user just expanded in a settled reply where they opened it.
      if (!chatStreamingRef.current && performance.now() - follow.current.clickedAt < 300 && el.scrollHeight - el.scrollTop - el.clientHeight >= 2) follow.current.on = false;
      if (follow.current.on) scrollToEnd(el);
      setAtBottom(follow.current.on || near);
    });
    observer.observe(el);
    observer.observe(transcript, { box: "border-box" });
    return () => observer.disconnect();
  }, [hasTranscript, trackScroll, scrollToEnd]);

  const botName = target?.kind === "bot" ? target.name : undefined;
  const liveBotId = target?.kind === "bot" && started ? target.id : null;
  const lastText = !busy && lastMessage ? previewLine(lastMessage.parts.map((p) => (p.type === "text" ? p.text : "")).join(" ")) : null;
  // This chat reports only its own activity; the roster combines it with the bot's other chats (a side chat can still
  // be waiting for approval while this one is idle). A reply that just ended re-reads the server's status if it showed busy.
  const chatStatus = awaitingApproval ? "waiting" : busy ? "working" : null;
  const wasActive = useRef(false);
  const serverStatus = liveBotId ? serverBots.find((b) => b.id === liveBotId)?.status : null;
  useEffect(() => {
    if (!liveBotId) return;
    setChatStatus(conversationId, liveBotId, chatStatus);
    if (wasActive.current && !chatStatus && serverStatus) router.refresh();
    wasActive.current = !!chatStatus;
  }, [liveBotId, conversationId, chatStatus, serverStatus, setChatStatus, router]);
  // Durable server runs own approvals after navigation; do not retain a stale waiting override.
  useEffect(() => {
    if (!liveBotId) return;
    return () => { setChatStatus(conversationId, liveBotId, null); };
  }, [liveBotId, conversationId, setChatStatus]);
  useEffect(() => {
    if (!liveBotId || !isBotHome || !lastText || !lastMessage) return;
    setBotLive(liveBotId, { preview: lastMessage.role === "user" ? `You: ${lastText}` : lastText, lastAt: new Date(lastMessage.metadata?.createdAt ?? Date.now()).toISOString() });
  }, [liveBotId, isBotHome, lastText, lastMessage, setBotLive]);
  const bubbles = target?.kind === "bot" || target?.kind === "group";
  const variant = bubbles ? "bubbles" : "plain";
  const tint = target?.kind === "bot" ? bubbleTint(target.icon) : undefined;
  const botStatusText =
    awaitingTasks ? "Waiting for delegated tasks…" : botState === "waiting" ? "Needs your approval" : botState === "thinking" ? "Thinking…" : botState === "working" ? (toolRunning ? `Working${elapsed ? ` · ${formatDuration(elapsed)}` : "…"}` : "Replying…") : null;
  const mentionList = target?.kind === "group" ? (target.members ?? []).map((m) => ({ id: m.id, name: m.name, icon: m.icon, label: m.label })) : [];
  const empty = messages.length === 0;
  const centeredBotHeader = target?.kind === "bot" && started;
  const overlayHeader = centeredBotHeader && !empty && !unavailable;
  const paneRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const pane = paneRef.current;
    const header = headerRef.current;
    if (!overlayHeader || !pane || !header) return;
    // Share the real header height with the scroller: controls gain a row on narrow
    // panes, and font sizing can change it too. Keep the first message below it.
    const measure = () => {
      const scroll = scrollRef.current;
      const atEnd = scroll && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 1;
      pane.style.setProperty("--bot-chat-header-height", `${header.getBoundingClientRect().height}px`);
      if (scroll && atEnd) scroll.scrollTop = scroll.scrollHeight;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => {
      observer.disconnect();
      pane.style.removeProperty("--bot-chat-header-height");
    };
  }, [overlayHeader]);
  const lastAssistantIdx = messages.map((m) => m.role).lastIndexOf("assistant");

  const approve = (id: string) => { if (!searchPendingRef.current && !stopTarget.current) addToolApprovalResponse({ id, approved: true }); };
  const deny = (id: string) => { if (!searchPendingRef.current && !stopTarget.current) addToolApprovalResponse({ id, approved: false, reason: "The user denied this action." }); };
  const alwaysAllow = async (id: string, toolName: string) => {
    if (searchPendingRef.current || stopTarget.current) return;
    if (target?.kind === "bot") await grantToolForBot(target.id, toolName).catch(() => {});
    approve(id);
  };

  return (
    <WorkspaceFileContext.Provider value={workspaceAllowed ? openWorkspaceFile : null}>
    <div className="flex h-full">
      <div ref={paneRef} className="@container/chat-pane flex h-full min-w-0 flex-1 flex-col">
        {/* Header */}
        <header ref={headerRef} className={cn(
          "shrink-0 gap-x-2 px-2 md:px-3",
          centeredBotHeader
            ? "grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-1 gap-y-1 pt-2 pb-3"
            : "flex min-h-14 flex-wrap items-center justify-between py-1",
          overlayHeader && styles.overlay,
        )}>
          <div className={cn(
            "flex min-w-0 max-w-full items-center gap-1",
            centeredBotHeader ? "z-10 col-start-1 row-start-1 justify-self-start" : target?.kind === "bot" ? "flex-[1_1_13rem]" : "flex-[1_1_8rem]",
            styles.controls,
          )}>
            <button onClick={() => setMobileOpen(true)} className="rounded-lg p-2 text-muted hover:bg-hover md:hidden" aria-label="Open sidebar">
              <MenuIcon className="h-5 w-5" />
            </button>
            {target?.kind === "group" ? (
              <GroupHeader group={target} />
            ) : !centeredBotHeader && (
              <TargetPicker
                value={target}
                apps={apps}
                bots={bots}
                locked={started && target?.kind === "bot"}
                onChange={(t) => {
                  if (embedded || (!started && t.kind === "app")) { setBrowserOpen(false); setWorkspaceOpen(false); setDetailsView(null); setTarget(t); }
                  else router.push(t.kind === "bot" ? `/?bot=${t.id}` : `/?app=${t.id}`);
                }}
              />
            )}
          </div>
          <div className={cn(
            "ml-auto flex max-w-full flex-wrap items-center justify-end gap-0.5 @min-[24rem]/chat-pane:gap-1",
            centeredBotHeader && "z-10 col-start-2 row-start-1 justify-self-end @min-[50rem]/chat-pane:max-w-[calc(50%-3rem)]",
            styles.controls,
          )}>
            {voiceTarget && <VoiceControl key={`${target?.kind}:${target?.id}`} target={voiceTarget} conversationId={conversationId} name={target?.name ?? "Assistant"} icon={target?.icon}
              disabled={unavailable || searchPending || !!retryAdmission || (!voiceActive && busy)} onActiveChange={setVoiceActive}
              onConversationChange={() => { void syncVoiceConversation().catch(() => {}); }}
              chatContext={streamingBusy ? [] : messages.slice(-8).map(m => ({ id: m.id, role: m.role, text: m.parts.map(p => p.type === "text" ? p.text : "").join("") }))} />}
            {user.isAdmin && <SpendingHealth />}
            {target?.kind === "bot" && !embedded && <BotChatNavigation botId={target.id} isHome={isBotHome} conversationId={conversationId} onNewHome={() => void executeCommand("/new", [])} />}
            {workspaceAllowed && (
              <button
                ref={workspaceToggleRef}
                onClick={() => { setDetailsView(null); setBrowserOpen(false); setWorkspaceOpen(value => !value); }}
                className={cn("rounded-lg p-2 hover:bg-hover", workspaceRunning ? "text-working" : "text-muted")}
                aria-label={workspaceOpen ? "Hide workspace" : "Open workspace"}
                aria-expanded={workspaceOpen}
                title={workspaceRunning ? "Working in the workspace" : "Workspace"}
              >
                <Monitor className={cn("h-4 w-4", workspaceRunning && "motion-safe:animate-pulse")} />
              </button>
            )}
            {target?.kind === "bot" && !embedded && !target.hermes && !target.hermesTeam && (
              <button ref={browserToggleRef} onClick={() => { setDetailsView(null); setWorkspaceOpen(false); setBrowserOpen(value => !value); }}
                className={cn("rounded-lg hover:bg-hover", target.codex ? "flex items-center gap-1.5 px-2 py-2 text-xs font-medium" : "p-2", browserOpen ? "text-fg" : "text-muted")}
                aria-label={browserOpen ? `Hide ${target.codex ? "computer" : "agent browser"}` : target.codex ? "View bot’s computer" : "View agent browser"} aria-expanded={browserOpen}
                title={target.codex ? "View bot’s computer" : "View the agent browser · read only"}>
                {target.codex ? <><Monitor className="h-4 w-4" aria-hidden /><span>Computer</span></> : <Eye className="h-4 w-4" aria-hidden />}
              </button>
            )}
            {started && !embedded && <ShareButton conversationId={conversationId} />}
            {target?.kind === "bot" && !embedded && (
              <Tip label={detailsLabel}>
                <button
                  ref={detailsToggleRef}
                  onClick={() => { setWorkspaceOpen(false); setBrowserOpen(false); if (detailsView) closeDetails(); else openDetails(); }}
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fg"
                  aria-label={detailsLabel}
                  aria-expanded={detailsView !== null}
                  aria-controls={controlledDetailsId}
                >
                  {detailsView ? <PanelRightClose aria-hidden className="h-5 w-5" /> : <PanelRightOpen aria-hidden className="h-5 w-5" />}
                </button>
              </Tip>
            )}
            <button onClick={() => router.push("/")} className={`rounded-lg p-2 text-muted hover:bg-hover md:hidden ${target?.kind === "bot" ? "hidden" : ""}`} aria-label="New chat">
              <SquarePen className="h-5 w-5" />
            </button>
          </div>
          {centeredBotHeader && <BotHeader bot={target} state={botState} status={botStatusText} />}
        </header>

        {(!target || unavailable) && <div role="status" className="mx-4 rounded-xl border border-border bg-surface px-4 py-3 text-sm">
          <p>{unavailableReason ?? (unavailable ? "This chat’s bot or model is unavailable. Your saved messages are still here." : "No models are available for New Chat. Ask an admin to add a model connection, or use a bot.")}</p>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
            <Link href="/bots" className="underline">Browse bots</Link>
            {user.canCreateBots && <Link href="/bots/new" className="underline">Create a bot</Link>}
            <Link href="/settings" className="underline">Choose a default model</Link>
            {user.isAdmin && <Link href="/admin/apps" className="underline">Manage connections</Link>}
          </div>
        </div>}
        {target?.kind === "bot" && !embedded && <PetChatActivity
          key={`${user.id}:${target.id}`}
          botId={target.id} conversationId={conversationId} status={status} unavailable={unavailable}
          approval={messages.at(-1)?.role === "assistant" && messages.at(-1)!.parts.some((p) => isToolUIPart(p) && p.state === "approval-requested") || false}
          failed={!!error || (messages.at(-1)?.role === "assistant" && messages.at(-1)!.parts.some((p) => p.type === "data-run-error" || p.type === "data-bot-error")) || false}
        />}

        {target?.kind === "bot" && target.hermesTeam && !embedded && <HermesTeamChatControls key={`${target.id}:${conversationId}`} botId={target.id} conversationId={conversationId} started={started} busy={busy} />}
        {started && hermes && target?.kind === "bot" && !embedded && <HermesNativeControls key={conversationId} conversationId={conversationId} />}

        {stopState !== "idle" && <div role={stopState === "unconfirmed" ? "alert" : "status"} className="mx-auto w-full max-w-3xl px-4 py-2 text-sm">
          {stopState === "pending" ? "Stopping reply… Waiting for the server." : <>
            Couldn’t confirm that the reply stopped. It may still be running. Your draft has been kept.{" "}
            <button className="underline" onClick={() => void stopReply()}>Retry stop</button>
          </>}
        </div>}

        {/* Keep one composer mounted while the first submission enters or leaves the transcript.
            Its newer draft, attachment uploads and focus belong to the conversation, not the layout. */}
        <div className={cn("flex min-h-0 flex-1 flex-col", empty && "items-center overflow-y-auto px-4 pt-6 pb-[12vh]")}>
          <div
            ref={empty ? undefined : scrollRef}
            className={empty ? "mt-auto w-full max-w-3xl shrink-0" : cn("relative min-h-0 flex-1 overflow-y-auto", overlayHeader && styles.scroller)}
            onScroll={empty ? undefined : (e) => setAtBottom(trackScroll(e.currentTarget))}
          >
            {empty ? <>
              {target?.kind === "group" ? (
                <div className="mb-8 flex flex-col items-center text-center">
                  <div className="mb-3 flex -space-x-3">
                    {target.members?.map((m) => (
                      <span key={m.id} className="rounded-full bg-bg p-0.5">
                        <BotAvatar botId={m.id} value={m.icon} size={48} className="h-12 w-12" />
                      </span>
                    ))}
                  </div>
                  <h1 className="text-2xl font-semibold">{target.name}</h1>
                  <div className="mt-3 w-full max-w-sm text-left"><GroupMembers members={target.members ?? []} /></div>
                  <p className="mt-2 max-w-lg text-sm text-muted">
                    Messages without an @mention go to {target.members?.[0]?.name ?? "the lead bot"}. Use @mentions to address other members.
                  </p>
                </div>
              ) : target?.kind === "bot" ? (
                <div className={cn("flex flex-col items-center text-center", (!centeredBotHeader || target.description) && "mb-8")}>
                  {!centeredBotHeader && <>
                    <BotAvatar botId={target.id} value={target.icon} size={112} state="idle" className="mb-4 h-28 w-28" />
                    <h1 className="max-w-full text-2xl font-semibold wrap-anywhere">{target.name}</h1>
                    {target.label && <span className="mt-1 max-w-full rounded-full bg-surface-2 px-2.5 py-0.5 text-xs text-muted wrap-anywhere">{target.label}</span>}
                  </>}
                  {target.description && <p className="mt-2 max-w-lg text-sm text-muted wrap-anywhere">{target.description}</p>}
                </div>
              ) : (
                <h1 className="mb-7 text-center text-[26px] font-medium tracking-tight text-balance wrap-anywhere sm:text-3xl">{branding.welcomeText}</h1>
              )}
            </> : (
              <div ref={transcriptRef} onClickCapture={() => { follow.current.clickedAt = performance.now(); }} className={cn("mx-auto w-full max-w-3xl px-4 pb-8 pt-4 md:px-6", bubbles ? "space-y-3" : "space-y-6", overlayHeader && styles.messages)}>
                <DelegatedApprovals conversationId={conversationId} />
                {messages.map((m, i) => [
                  <TimeDivider key={`t-${m.id}`} at={m.metadata?.createdAt} previous={i > 0 ? messages[i - 1].metadata?.createdAt : undefined} />,
                  m.role === "user" ? (
                    <UserMessage key={m.id} message={m} branch={branchInfo(m, i)} onEdit={busy || unavailable || searchPending || retryAdmission ? undefined : (t) => editMessage(i, t)} onReply={busy || unavailable || searchPending || retryAdmission ? undefined : () => chooseReply(m)} variant={variant} tint={tint} />
                  ) : (
                    <AssistantMessage
                      key={m.id}
                      variant={variant}
                      message={m}
                      readOnly={unavailable || searchPending || !!retryAdmission || stopState !== "idle"}
                      onReply={busy || unavailable || searchPending || retryAdmission ? undefined : index => chooseReply(m, index)}
                      streaming={busy && i === messages.length - 1}
                      isLast={i === lastAssistantIdx}
                      branch={branchInfo(m, i)}
                      botName={botName}
                      avatar={target?.kind === "bot" ? { botId: target.id, value: target.icon } : undefined}
                      feedback={feedback[m.id]}
                      onFeedback={(v) => {
                        setFeedback((f) => ({ ...f, [m.id]: v }));
                        void setMessageFeedback(conversationId, m.id, v);
                      }}
                      onRegenerate={
                        busy || unavailable || searchPending || retryAdmission || messages[i - 1]?.role !== "user"
                          ? undefined
                          : () => {
                              if (searchPendingRef.current) return;
                              cancelReply();
                              keepCurrentBranch();
                              regenerate({ messageId: m.id, body: targetBody });
                            }
                      }
                      onApprove={unavailable ? () => {} : approve}
                      onDeny={unavailable ? () => {} : deny}
                      onAlwaysAllow={target?.kind === "bot" ? alwaysAllow : undefined}
                    />
                  ),
                ])}
                {bubbles && busy && botState === "thinking" && (
                  <BotThinking botId={target?.kind === "bot" ? target.id : undefined} avatar={target?.kind === "group" ? undefined : target?.icon}
                    indented={target?.kind === "bot" && messages.at(-1)?.role === "assistant" && hasContent(messages.at(-1)!)} />
                )}
                {!bubbles && status === "submitted" && messages[messages.length - 1]?.role === "user" && <span className="streaming-dot" />}
                {savedGroupPrompt && !unavailable && (
                  <div className="rounded-2xl border border-border p-3 text-sm">
                    The group has no saved reply yet. Retrying may repeat tool actions the group already completed.{" "}
                    <button disabled={searchPending || checkingRetry || stopState !== "idle"} className="underline disabled:opacity-50" onClick={() => void retryReply()}>
                      Recover group reply
                    </button>
                  </div>
                )}
                {error && status === "error" && (
                  <div role="alert" className="rounded-2xl border border-danger/30 bg-danger/5 p-3 text-sm text-danger">
                    {errorText(error)}{" "}
                    {retryAdmission && target?.kind === "group" && !unsavedGroupReply && <span>If the reply was lost, retrying may repeat tool actions already completed by the group. </span>}
                    {/Connected accounts/.test(errorText(error)) && (
                      <Link href="/settings?tab=connected-accounts" className="mr-2 underline">
                        Open settings
                      </Link>
                    )}
                    <button disabled={unavailable || searchPending || checkingRetry || confirmingAppAction || stopState !== "idle"} className="underline disabled:opacity-50" onClick={() => void retryReply()}>
                      {retryAdmission?.kind === "regenerate" ? "Reload saved reply" : "Retry"}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
          <div className={empty ? "mb-auto w-full max-w-3xl shrink-0" : "relative mx-auto w-full max-w-3xl px-4 pb-3 md:px-6"}>
              {/* Replies fade out under the composer instead of colliding with it. */}
              {!empty && !atBottom && <div aria-hidden className="pointer-events-none absolute inset-x-0 -top-8 h-8 bg-gradient-to-t from-bg to-transparent" />}
              {!empty && !atBottom && (
                <button
                  onClick={() => {
                    const el = scrollRef.current;
                    follow.current.on = true;
                    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
                  }}
                  className="absolute -top-12 left-1/2 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full border border-border bg-bg shadow"
                  aria-label="Scroll to bottom"
                >
                  <ArrowDown className="h-4 w-4" />
                </button>
              )}
              {commandResult && <CommandResultCard result={commandResult} onClose={() => setCommandOutput(null)} />}
              {hermes && composerCommandList?.some(c => c.value === "/yolo") && <SessionYoloStatus state={catalog?.yolo} />}
              <Composer
                tools={target && <NativeSearchControl key={`${target.kind}:${target.id}`} target={target} conversationId={conversationId} started={persisted} busy={busy || !!retryAdmission} onChange={searchChanged} />}
                ref={composerRef}
                focusState={composerFocusState}
                autoFocus={empty}
                onSend={send}
                onStop={stopReply}
                voiceActive={voiceActive}
                busy={busy && (!confirmingAppAction || streamingBusy)}
                stopping={stopState === "pending"}
                sendDisabled={stopState !== "idle" || !!retryAdmission || checkingRetry || confirmingAppAction}
                disabled={!target || unavailable || searchPending}
                skills={skills}
                hermesCommands={hermesCommands}
                commands={composerCommandList}
                mentions={mentionList}
                replyTo={replyTo}
                onCancelReply={cancelReply}
                tint={tint}
                placeholder={target ? (target.kind === "app" ? "Ask anything" : `Message ${target.name}`) : "Select a model or browse bots"}
              />
              {empty && target?.kind === "app" && !embedded && (
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {HOME_SUGGESTIONS.map((s) => (
                    <button key={s.label} onClick={() => composerRef.current?.suggest(s.text, HOME_SUGGESTIONS.map((h) => h.text))} disabled={unavailable || searchPending} className="min-h-11 rounded-full border border-border px-4 py-2 text-sm text-muted hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50">
                      {s.label}
                    </button>
                  ))}
                </div>
              )}
              {empty && target?.kind === "bot" && !!target.starters?.length && (
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {target.starters.map((s) => (
                    <button key={s} onClick={() => void composerRef.current?.submit(s)} disabled={unavailable || searchPending} className="min-h-11 max-w-full rounded-full border border-border px-4 py-2 text-sm wrap-anywhere text-muted hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50">
                      {s}
                    </button>
                  ))}
                </div>
              )}
              {!empty && <p className="mt-2 text-center text-xs text-muted">AI can make mistakes. Check important info.</p>}
          </div>
        </div>
      </div>
      {workspaceAllowed && <WorkspaceBrowser open={workspaceOpen} onClose={closeWorkspace} fileRequest={workspaceFileRequest} history={workspaceHistory} onInsertPath={path => composerRef.current?.appendText(`\`${path}\``)} />}
      {target?.kind === "bot" && !embedded && target.codex && <ComputerViewer open={browserOpen} onClose={closeBrowser} conversationId={conversationId} />}
      {target?.kind === "bot" && !embedded && !target.codex && !target.hermes && !target.hermesTeam && <AgentBrowserViewer open={browserOpen} onClose={closeBrowser} conversationId={conversationId} />}
      {target?.kind === "bot" && !embedded && (
        <div id={detailsId} onFocusCapture={(event) => { detailsFocusRef.current = event.target; }} hidden={detailsView !== "desktop"}>
          {detailsView === "desktop" && <BotSidePanel bot={target} onClose={closeDetails} panelId={detailsId} />}
        </div>
      )}
      {target?.kind === "bot" && !embedded && <Dialog open={detailsView === "mobile"} onOpenChange={(open) => { if (!open) setDetailsView(null); }}>
        <DialogContent title={`${target.name} activity`} description="Recent activity, outputs and routines" className="p-2" hideClose onCloseAutoFocus={(event) => { event.preventDefault(); detailsToggleRef.current?.focus(); }}>
          <div id={`${detailsId}-mobile`} onFocusCapture={(event) => { detailsFocusRef.current = event.target; }} className="h-[70vh]"><BotSidePanel mobile bot={target} onClose={closeDetails} panelId={`${detailsId}-mobile`} /></div>
        </DialogContent>
      </Dialog>}
    </div>
    </WorkspaceFileContext.Provider>
  );
}

/** Center on the conversation pane; narrow panes give the controls their own row. */
function BotHeader({ bot, state, status }: { bot: TargetOption; state: BlobState; status: string | null }) {
  return (
    <div className="col-span-2 col-start-1 row-start-2 flex min-w-0 items-center justify-center gap-2 px-2 @min-[36rem]/chat-pane:flex-col @min-[36rem]/chat-pane:gap-1 @min-[36rem]/chat-pane:text-center @min-[50rem]/chat-pane:row-start-1">
      {/* Scale the whole avatar so sprite cells and emoji fallbacks keep their proportions. */}
      <div className={cn("size-[36px] shrink-0 @min-[36rem]/chat-pane:size-[84px]", styles.avatar)}>
        <BotAvatar botId={bot.id} value={bot.icon} size={84} state={state} className="origin-top-left scale-[0.428571] @min-[36rem]/chat-pane:scale-100" />
      </div>
      <div className={cn("min-w-0 max-w-lg leading-tight", styles.identity)}>
        <h1 title={bot.name} className="truncate text-[15px] font-medium">{bot.name}</h1>
        <div title={status ?? bot.label ?? undefined} aria-live="polite" className={cn("truncate text-xs", state === "waiting" ? "text-warn" : state === "idle" ? "text-muted" : "text-working")}>
          {status ?? bot.label ?? "Ready"}
        </div>
      </div>
    </div>
  );
}

/** Shown while a bot is getting started on a reply: its avatar glances around instead of typing dots. */
/** `indented`: the reply above already shows the bot's avatar, so this row lines up under it instead of repeating it. */
function BotThinking({ avatar, botId, indented }: { avatar?: string | null; botId?: string; indented?: boolean }) {
  return (
    <div role="status" className="flex items-center gap-2 text-sm text-muted">
      {indented ? <span aria-hidden className="w-7 shrink-0" /> : <BotAvatar botId={botId} value={avatar} size={28} state="thinking" className="h-7 w-7" />}
      <span className="motion-safe:animate-pulse">Thinking…</span>
    </div>
  );
}

/** A centred time between messages that are far apart (and before the first), like Grok Bot and ChatGPT desktop. */
function TimeDivider({ at, previous }: { at?: number; previous?: number }) {
  if (!at || at === Number.MAX_SAFE_INTEGER || (previous && at - previous < 30 * 60_000)) return null;
  const d = new Date(at);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const time = d.toLocaleTimeString("en", { hour: "numeric", minute: "2-digit" });
  const day =
    at >= startOfToday ? "Today" : at >= startOfToday - 86_400_000 ? "Yesterday" : at >= startOfToday - 6 * 86_400_000 ? d.toLocaleDateString("en", { weekday: "long" }) : d.toLocaleDateString("en", { month: "short", day: "numeric" });
  return (
    <div suppressHydrationWarning className="pt-1 text-center text-xs text-subtle">
      {day} {time}
    </div>
  );
}

/** The server's own message (JSON {error} from the chat API, or the stream's error text), else a generic one. */
function errorText(err: Error): string {
  const raw = err.message?.trim() ?? "";
  try {
    const j = JSON.parse(raw) as { error?: unknown };
    if (typeof j?.error === "string" && j.error) return j.error;
  } catch {
    if (raw && raw.length <= 400 && !raw.startsWith("<")) return raw;
  }
  return "Something went wrong.";
}
