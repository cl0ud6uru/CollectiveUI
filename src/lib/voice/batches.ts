import { newId } from "@/lib/ids";
import { orderedFragments, type VoiceFragment } from "./policy";

export const VOICE_SAVE_BYTES = 64_000;
export const VOICE_TURN_BYTES = 1024 * 1024;

export type VoiceBatch = { conversationId: string; sessionId: string; batchId: string; fragments: VoiceFragment[]; delegate: boolean };

const encoder = new TextEncoder();
// Foundation also escapes slashes when the shared iOS engine forwards a JSON body.
const encodedSize = (value: unknown) => encoder.encode(JSON.stringify(value).replaceAll("/", "\\/")).byteLength;

export function fitsVoiceTurn(batch: VoiceBatch) {
  // Allow for the extra byte when a delegation is retried as save-only and for native number formatting.
  return batch.fragments.length <= 200 && encodedSize(batch) <= VOICE_TURN_BYTES - 1024;
}

/** Pack already compacted fragments. Each chunk has an independent, stable retry identity. */
export function saveBatches(batch: VoiceBatch): VoiceBatch[] {
  const batches: VoiceBatch[] = [];
  let current: VoiceBatch = { ...batch, delegate: false, fragments: [] };
  const overhead = encodedSize(current);
  let bytes = overhead;
  for (const fragment of orderedFragments(batch.fragments)) {
    const size = encodedSize(fragment);
    if (current.fragments.length && (bytes + size + 1 > VOICE_SAVE_BYTES - 1024 || current.fragments.length >= 200)) {
      batches.push(current);
      current = { ...current, batchId: newId(), fragments: [] };
      bytes = overhead;
    }
    bytes += size + (current.fragments.length ? 1 : 0);
    current.fragments.push(fragment);
  }
  if (current.fragments.length) batches.push(current);
  return batches;
}
