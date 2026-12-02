import * as Clipboard from "expo-clipboard";
import { clipboardCodeForEntry } from "@/lib/pending-signin";

async function readClipboardText(): Promise<string | null> {
  const text = await Clipboard.getStringAsync();
  return typeof text === "string" ? text : null;
}

/** Tap always reads. Resume reads only on Android, where it does not raise the iOS paste banner. */
export function readClipboardCode(platform: string, reason: "tap" | "resume"): Promise<string | null> {
  return clipboardCodeForEntry({
    platform,
    reason,
    read: readClipboardText,
  });
}
