import {
  createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode, type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { ChatMessage } from "../model/chatMessage";
import { PIN_TOGGLE_INSET, readPinnedTurn, type PinPrompt } from "../model/chatTurnPin";
import { buildReferencedUserMessage } from "../model/userMessageReferences";

type Pin = { user: PinPrompt; process: HTMLElement | null };
type Slot = { process: HTMLElement; target: HTMLElement; reveal: (expanded: boolean) => void };
const ProcessSlot = createContext<Slot | null>(null);

// Keep the in-flow button's exact footprint for virtual measurement. The pinned
// control comes from the same render, including the live timer and fold handler.
export function ProcessToggleSlot({ children, expanded }: { children: ReactNode; expanded: boolean }) {
  const anchor = useRef<HTMLDivElement>(null);
  const slot = useContext(ProcessSlot);
  const pinned = slot && slot.process === anchor.current;
  return <>
    <div data-chat-process-anchor="" ref={anchor} style={pinned ? { visibility: "hidden" } : undefined}>
      {children}
    </div>
    {pinned && createPortal(
      <div className="chat-turn-pin__process" onClickCapture={() => slot.reveal(expanded)}>{children}</div>,
      slot.target,
    )}
  </>;
}

type Props = {
  messages: ChatMessage[];
  partialPrompt?: PinPrompt;
  listRef: RefObject<HTMLDivElement | null>;
  scrollParentRef: RefObject<HTMLDivElement | null>;
  onLocateUser: (id: string) => void;
  onUserScroll: (moved: boolean) => void;
  following: boolean;
  children: ReactNode;
};

function preview(user: PinPrompt) {
  const text = user.content.trim();
  if (text) return text;
  const referenced = buildReferencedUserMessage(user);
  return referenced?.references.map(item => item.title).join("、") || "（附件消息）";
}

export function ChatTurnPin({ messages, partialPrompt, listRef, scrollParentRef, onLocateUser, onUserScroll,
  following, children }: Props) {
  const header = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLButtonElement>(null);
  const target = useRef<HTMLDivElement>(null);
  const [pin, setPin] = useState<Pin | null>(null);
  const active = useRef<Pin | null>(null);
  const measure = useRef<() => void>(() => {});

  useLayoutEffect(() => {
    measure.current = () => {
      const parent = scrollParentRef.current;
      const list = listRef.current;
      const bar = header.current;
      if (!parent || !list || !bar) return;
      const { user, process, visible, nextTop } = readPinnedTurn(
        messages, list, parent.getBoundingClientRect().top, title.current?.offsetHeight ?? 0, partialPrompt,
      );
      const previous = active.current;
      if (user !== previous?.user || (user && process !== previous?.process)) {
        active.current = user ? { user, process } : null;
        setPin(active.current);
      }
      bar.style.visibility = visible ? "visible" : "hidden";
      if (visible) {
        bar.style.transform = "translateY(" + Math.min(0, nextTop - bar.offsetHeight) + "px)";
      }
    };
    measure.current();
  });

  // The scroll parent is outside this component. Its ref may not be attached
  // until after child layout effects on the initial, non-virtual render.
  useEffect(() => {
    const parent = scrollParentRef.current;
    const list = listRef.current;
    if (!parent || !list) return;
    const sync = () => measure.current();
    const observer = new ResizeObserver(sync);
    observer.observe(parent);
    observer.observe(list);
    if (header.current) observer.observe(header.current);
    parent.addEventListener("scroll", sync, { passive: true });
    sync();
    return () => {
      observer.disconnect();
      parent.removeEventListener("scroll", sync);
    };
  }, [listRef, scrollParentRef]);

  const slot = useMemo<Slot | null>(() => {
    const process = pin?.process;
    if (!process || !target.current) return null;
    return {
      process, target: target.current,
      reveal(expanded) {
        const parent = scrollParentRef.current;
        if (!parent || !process.isConnected || (following && expanded)) return;
        // A long historical process can be many screens high. Bring its start
        // under the pinned label before folding, so the next turn cannot jump in.
        const delta = process.getBoundingClientRect().top - parent.getBoundingClientRect().top
          - (title.current?.offsetHeight ?? 0) - PIN_TOGGLE_INSET;
        if (delta < -1) {
          parent.scrollTop += delta + 1;
          onUserScroll(true);
        }
      },
    };
  }, [pin?.process, following, onUserScroll, scrollParentRef]);
  const text = useMemo(() => pin ? preview(pin.user) : "", [pin?.user]);

  return <ProcessSlot.Provider value={slot}>
    <div className="chat-turn-pin">
      <div className="chat-turn-pin__surface" ref={header}>
        <button className="chat-turn-pin__prompt" type="button" ref={title}
          title="定位到用户消息" onClick={() => pin && onLocateUser(pin.user.id)}>
          <span>{text}</span>
        </button>
        <div ref={target} />
      </div>
    </div>
    {children}
  </ProcessSlot.Provider>;
}
