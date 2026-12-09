import { HttpError } from "@/lib/authz";
import type { ResumeState } from "./types";

export const NATIVE_BUDGET_EXHAUSTED = "This reply exhausted its deadline or model-step budget. Start a new request to continue.";

export function nativeContinuationExhausted(resumeState: ResumeState | null, now = Date.now()): boolean {
  const native = resumeState?.native;
  return !!native && (native.deadlineAt <= now || native.stepsUsed >= native.maxSteps);
}

/** Check the retained budget under the run lock before accepting any approval decisions. */
export function assertNativeContinuationBudget(resumeState: ResumeState | null, now = Date.now()): void {
  if (nativeContinuationExhausted(resumeState, now))
    throw new HttpError(409, NATIVE_BUDGET_EXHAUSTED);
}
