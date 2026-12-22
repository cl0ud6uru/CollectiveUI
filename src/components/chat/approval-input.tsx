"use client";

import { useState } from "react";
import { approvalFields } from "@/lib/chat/approval-fields";

/** What a tool will be called with: readable rows first, with the exact JSON one click away. */
export function ApprovalInput({ value }: { value: unknown }) {
  const [open, setOpen] = useState(false);
  const fields = approvalFields(value);
  const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const code = "overflow-x-auto whitespace-pre-wrap break-words font-mono text-xs";
  if (!fields) return raw && raw !== "null" ? <pre className={`max-h-64 overflow-y-auto rounded-lg bg-surface-2 p-3 ${code}`}>{raw}</pre> : null;
  if (!fields.length) return <p className="text-sm text-muted">No extra details were provided.</p>;
  return (
    <div>
      <dl className="max-h-72 space-y-2 overflow-y-auto rounded-lg bg-surface-2 p-3 text-sm">
        {fields.map((field) => (
          <div key={field.label} className="gap-3 sm:flex">
            <dt className="shrink-0 text-muted sm:w-28 sm:wrap-anywhere">{field.label}</dt>
            <dd className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">{field.code ? <pre className={code}>{field.value}</pre> : field.value}</dd>
          </div>
        ))}
      </dl>
      <details className="mt-2 text-xs text-muted" onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="w-fit cursor-pointer py-1 hover:text-fg">Technical details</summary>
        {open && <pre className={`mt-1 max-h-64 overflow-y-auto rounded-lg bg-surface-2 p-3 ${code}`}>{raw}</pre>}
      </details>
    </div>
  );
}
