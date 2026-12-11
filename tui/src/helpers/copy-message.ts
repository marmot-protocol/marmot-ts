import { copyToClipboard } from "./clipboard.js";

/**
 * Puts a message on the clipboard exactly as it was written, so a mention is
 * copied as the `nostr:` link it stands for and not as the name the timeline
 * shows for it. Returns false when there is nothing to copy or no clipboard
 * tool was found.
 */
export async function copyMessageText(
  message: { content: string },
  copy: (text: string) => Promise<boolean> = copyToClipboard,
): Promise<boolean> {
  return message.content ? copy(message.content) : false;
}
