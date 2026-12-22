import { HttpError } from "@/lib/authz";
import { runConfig, type AgentRun, type ResumeState } from "./types";

export const NATIVE_BUDGET_EXHAUSTED = "This reply exhausted its deadline or model-step budget. Start a new request to continue.";

export const ROUTINE_APPROVAL_EXPIRED = "Nobody answered this approval in time, so the action was denied. Run the routine again.";

type Native = NonNullable<ResumeState["native"]>;

/**
 * A native routine pausing for a person: keeps the execution time it has left and gives the approval its own expiry.
 * Interactive replies and delegated tasks keep their absolute deadline, and so does a routine with no time left.
 */
export function openApprovalWindow(run: Pick<AgentRun, "background" | "executionMode">, native: Native, now = Date.now()): Native {
  const remainingMs = native.deadlineAt - now;
  if (!run.background || run.executionMode === "async_delegate" || remainingMs <= 0) return native;
  return { ...native, remainingMs, deadlineAt: now + runConfig().routineApprovalTimeoutMs };
}

/** The approval was answered: only the execution time left at the pause remains. */
export function closeApprovalWindow({ remainingMs, ...native }: Native, now = Date.now()): Native {
  return remainingMs === undefined ? native : { ...native, deadlineAt: now + remainingMs };
}

/** Why a waiting run can't continue. */
export function nativeExhaustedText(resumeState: ResumeState | null): string {
  const native = resumeState?.native;
  return native?.remainingMs !== undefined && native.stepsUsed < native.maxSteps ? ROUTINE_APPROVAL_EXPIRED : NATIVE_BUDGET_EXHAUSTED;
}

export function nativeContinuationExhausted(resumeState: ResumeState | null, now = Date.now()): boolean {
  const native = resumeState?.native;
  return !!native && (native.deadlineAt <= now || native.stepsUsed >= native.maxSteps);
}

/** Check the retained budget under the run lock before accepting any approval decisions. */
export function assertNativeContinuationBudget(resumeState: ResumeState | null, now = Date.now()): void {
  if (nativeContinuationExhausted(resumeState, now))
    throw new HttpError(409, nativeExhaustedText(resumeState));
}
