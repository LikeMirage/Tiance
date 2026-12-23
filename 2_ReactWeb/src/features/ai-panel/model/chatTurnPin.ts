import type { ChatMessage } from "./chatMessage";
import type { UserMessageNavigationItem } from "./userMessageNavigation";

export type PinPrompt = Pick<ChatMessage, "id" | "content" | "references">;

// A page may start inside a reply. Only use an indexed prompt when its reply
// ID belongs to this partial turn, never a guess based on the page number.
export function indexedPrompt(messages: ChatMessage[], items: UserMessageNavigationItem[]): PinPrompt | undefined {
  if (!messages.length || messages[0].role === "user") return;
  const replies = new Set<string>();
  for (const message of messages) {
    if (message.role === "user") break;
    if (message.role === "assistant") replies.add(message.id);
  }
  const match = items.find(item => item.assistantMessageId && replies.has(item.assistantMessageId));
  if (match) return { id: match.userMessageId, content: match.userPreview };
}

// The in-flow toggle has 2px vertical padding and the pinned one has 6px.
// Pin when their text baselines meet, including when scrolling back up.
export const PIN_TOGGLE_INSET = 4;

export function readPinnedTurn(messages: ChatMessage[], list: HTMLElement, top: number, labelHeight: number,
  partialPrompt?: PinPrompt) {
  let index = -1;
  let pastStart = false;
  let nextTop = Infinity;
  let prompt: HTMLElement | null = null;
  let process: HTMLElement | null = null;

  // Virtual lists can also mount the last message or an offscreen navigation
  // target. Only rows that reached the top edge can own the pinned controls.
  for (const row of list.children) {
    const position = Number((row as HTMLElement).dataset.chatRow);
    const message = messages[position];
    if (!message) continue;
    const rowTop = row.getBoundingClientRect().top;
    if (message.role === "user") {
      const element = row.querySelector<HTMLElement>(".chat-msg--user");
      const promptTop = element?.getBoundingClientRect().top ?? rowTop;
      if (promptTop >= top) {
        nextTop = promptTop - top;
        break;
      }
      prompt = element;
      process = null;
    }
    if (rowTop > top + labelHeight + PIN_TOGGLE_INSET) break;
    if (rowTop < top) pastStart = true;
    index = position;
    if (message.role === "assistant") {
      const anchor = row.querySelector<HTMLElement>("[data-chat-process-anchor]");
      if (anchor && anchor.getBoundingClientRect().top <= top + labelHeight + PIN_TOGGLE_INSET) {
        process = anchor;
      }
    }
  }

  // The prompt may be far outside the mounted window of a long response.
  while (index >= 0 && messages[index].role !== "user") index--;
  // Navigation leaves 8px above the new turn. Don't show a sliver of the previous one.
  const current = index >= 0 ? messages[index] : pastStart ? partialPrompt : undefined;
  const user = nextTop < 9 ? undefined : current;
  const content = prompt?.querySelector<HTMLElement>(".chat-msg__user-content");
  // Short text stays put as soon as it hits the edge. Long messages and
  // attachments must scroll freely before the compact preview takes over.
  const fits = content && !user?.references?.length && content.offsetHeight + 16 <= labelHeight + 1;
  const visible = Boolean(user && (fits || !prompt || prompt.getBoundingClientRect().bottom <= top + labelHeight));
  return { user, process, visible, nextTop };
}
