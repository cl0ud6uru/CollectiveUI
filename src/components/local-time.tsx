"use client";

import { useSyncExternalStore } from "react";
import { formatAdminTimestamp } from "@/lib/admin/timestamp";

const noopSubscribe = () => () => {};

/** A time in the reader's own zone and locale. The server knows neither, so its HTML shows labelled UTC until hydration. */
export function LocalTime({ value }: { value: string }) {
  const hydrated = useSyncExternalStore(noopSubscribe, () => true, () => false);
  return <time dateTime={value}>{hydrated ? new Date(value).toLocaleString() : formatAdminTimestamp(value)}</time>;
}
