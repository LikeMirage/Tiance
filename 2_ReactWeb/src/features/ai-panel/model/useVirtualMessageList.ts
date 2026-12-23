import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";

import type { ChatMessage } from "./chatMessage";

type UseVirtualMessageListOptions = {
  enabled: boolean;
  keepLastMessageMounted?: boolean;
  keepMessageMountedId?: string | null;
  navigationMessageId?: string | null;
  estimateSize?: number;
  messages: ChatMessage[];
  overscanPx?: number;
  scrollParentRef: RefObject<HTMLDivElement | null>;
  sizeCacheRef?: MutableRefObject<Map<string, number>>;
};

export type VirtualMessageItem = {
  index: number;
  key: string;
  message: ChatMessage;
  size: number;
  start: number;
};

const DEFAULT_ESTIMATE_SIZE = 140;
const DEFAULT_OVERSCAN_PX = 720;

export function useVirtualMessageList({
  enabled,
  keepLastMessageMounted = false,
  keepMessageMountedId = null,
  navigationMessageId = null,
  estimateSize = DEFAULT_ESTIMATE_SIZE,
  messages,
  overscanPx = DEFAULT_OVERSCAN_PX,
  scrollParentRef,
  sizeCacheRef,
}: UseVirtualMessageListOptions) {
  const listRef = useRef<HTMLDivElement>(null);
  const internalSizeCacheRef = useRef(new Map<string, number>());
  const heightsRef = sizeCacheRef ?? internalSizeCacheRef;
  const offsetsRef = useRef<number[]>([0]);
  const pendingShift = useRef<{ offsets: number[]; pixels: number } | null>(null);
  const contentTopRef = useRef(0);
  const viewportRef = useRef({ height: 0, scrollTop: 0 });
  const [measureVersion, setMeasureVersion] = useState(0);
  const [viewport, setViewport] = useState({ height: 0, scrollTop: 0 });

  const updateViewport = useCallback(() => {
    const scrollEl = scrollParentRef.current;
    const listEl = listRef.current;
    if (!scrollEl || !listEl) return;

    const parentRect = scrollEl.getBoundingClientRect();
    const listRect = listEl.getBoundingClientRect();
    const contentTop = listRect.top - parentRect.top + scrollEl.scrollTop;
    const nextViewport = {
      height: scrollEl.clientHeight,
      scrollTop: scrollEl.scrollTop,
    };

    contentTopRef.current = contentTop;
    viewportRef.current = nextViewport;
    setViewport((previous) =>
      previous.height === nextViewport.height &&
      previous.scrollTop === nextViewport.scrollTop
        ? previous
        : nextViewport,
    );
  }, [scrollParentRef]);

  useLayoutEffect(() => {
    if (!enabled) return;
    updateViewport();
  }, [enabled, messages.length, updateViewport]);

  useEffect(() => {
    if (!enabled) return undefined;
    const scrollEl = scrollParentRef.current;
    if (!scrollEl) return undefined;

    let frameId: number | null = null;
    const scheduleUpdate = () => {
      if (frameId !== null) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        updateViewport();
      });
    };

    const resizeObserver = new ResizeObserver(scheduleUpdate);
    resizeObserver.observe(scrollEl);
    if (listRef.current) {
      resizeObserver.observe(listRef.current);
    }
    scrollEl.addEventListener("scroll", scheduleUpdate, { passive: true });
    window.addEventListener("resize", scheduleUpdate);
    scheduleUpdate();

    return () => {
      resizeObserver.disconnect();
      scrollEl.removeEventListener("scroll", scheduleUpdate);
      window.removeEventListener("resize", scheduleUpdate);
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [enabled, scrollParentRef, updateViewport]);

  useEffect(() => {
    if (!enabled || sizeCacheRef) return;
    const messageIds = new Set(messages.map((message) => message.displayKey ?? message.id));
    heightsRef.current.forEach((_, messageId) => {
      if (!messageIds.has(messageId)) {
        heightsRef.current.delete(messageId);
      }
    });
  }, [enabled, heightsRef, messages, sizeCacheRef]);

  const layout = useMemo(() => {
    const offsets = new Array<number>(messages.length + 1);
    offsets[0] = 0;
    messages.forEach((message, index) => {
      offsets[index + 1] =
        offsets[index] + (heightsRef.current.get(message.displayKey ?? message.id) ?? estimateSize);
    });
    offsetsRef.current = offsets;
    return {
      offsets,
      totalSize: offsets[offsets.length - 1] ?? 0,
    };
  }, [estimateSize, measureVersion, messages]);

  useLayoutEffect(() => {
    const shift = pendingShift.current;
    if (!shift || shift.offsets === layout.offsets) return;
    pendingShift.current = null;
    const parent = scrollParentRef.current;
    if (enabled && parent) {
      parent.scrollTop += shift.pixels;
      updateViewport();
    }
  }, [enabled, layout.offsets, scrollParentRef, updateViewport]);

  const previousFirstRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const previous = previousFirstRef.current;
    const first = messages[0]?.id ?? null;
    previousFirstRef.current = first;
    if (!enabled || !previous || previous === first) return;
    const index = messages.findIndex((message) => message.id === previous);
    const parent = scrollParentRef.current;
    if (index > 0 && parent) {
      // Prepending history must preserve the message currently being read.
      parent.scrollTop += layout.offsets[index];
      updateViewport();
    }
  }, [enabled, layout.offsets, messages, scrollParentRef, updateViewport]);

  const virtualItems = useMemo(() => {
    if (!enabled || messages.length === 0) return [];

    const viewportStart = Math.max(
      0,
      viewport.scrollTop - contentTopRef.current - overscanPx,
    );
    const viewportEnd = Math.min(
      layout.totalSize,
      viewport.scrollTop - contentTopRef.current + viewport.height + overscanPx,
    );
    const startIndex = findFirstVisibleIndex(layout.offsets, viewportStart);
    const endIndex = findLastVisibleIndex(layout.offsets, viewportEnd);
    const items: VirtualMessageItem[] = [];

    for (let index = startIndex; index <= endIndex; index += 1) {
      const message = messages[index];
      if (!message) continue;
      items.push({
        index,
        key: message.displayKey ?? message.id,
        message,
        size: layout.offsets[index + 1] - layout.offsets[index],
        start: layout.offsets[index],
      });
    }

    const pinnedIndexes = [keepLastMessageMounted ? messages.length - 1 : -1,
      navigationMessageId ? messages.findIndex((message) => message.id === navigationMessageId) : -1,
      keepMessageMountedId ? messages.findIndex((message) => message.id === keepMessageMountedId) : -1];
    for (const index of pinnedIndexes) {
      if (index < 0 || items.some((item) => item.index === index)) continue;
      items.push({ index, key: messages[index].displayKey ?? messages[index].id, message: messages[index],
        size: layout.offsets[index + 1] - layout.offsets[index], start: layout.offsets[index] });
    }
    items.sort((left, right) => left.index - right.index);

    return items;
  }, [
    enabled,
    keepLastMessageMounted,
    keepMessageMountedId,
    navigationMessageId,
    layout.offsets,
    layout.totalSize,
    messages,
    overscanPx,
    viewport.height,
    viewport.scrollTop,
  ]);

  const measureMessage = useCallback((
    messageId: string,
    index: number,
    height: number,
    pendingContent = false,
  ) => {
    if (!enabled || height <= 0) return;
    const previousHeight = heightsRef.current.get(messageId);
    const nextHeight = Math.ceil(height);
    if (previousHeight === nextHeight) return;

    const scrollEl = scrollParentRef.current;
    const previousEffectiveHeight = previousHeight ?? estimateSize;
    const delta = nextHeight - previousEffectiveHeight;
    // Reattached Markdown can start with an empty placeholder. Keep its
    // previous height, but publish growth from tool cards in the same row.
    if (pendingContent && delta < 0) return;
    const rowBottom = offsetsRef.current[index + 1] ?? 0;
    const viewportStart =
      (scrollEl?.scrollTop ?? viewportRef.current.scrollTop) - contentTopRef.current;

    heightsRef.current.set(messageId, nextHeight);
    setMeasureVersion((version) => version + 1);

    if (!scrollEl || delta === 0) return;
    if (rowBottom < viewportStart) {
      // Reopening a distant row can grow the rows above it by several screens.
      // The old list height caps scrollTop until the measured layout commits.
      const desired = scrollEl.scrollTop + delta + (pendingShift.current?.pixels ?? 0);
      scrollEl.scrollTop = desired;
      const remaining = desired - scrollEl.scrollTop;
      pendingShift.current = remaining > 1 ? { offsets: offsetsRef.current, pixels: remaining } : null;
    }
  }, [enabled, estimateSize, scrollParentRef]);

  return {
    isVirtualized: enabled,
    listRef,
    measureMessage,
    totalSize: layout.totalSize,
    virtualItems,
  };
}

function findFirstVisibleIndex(offsets: number[], target: number) {
  let low = 0;
  let high = Math.max(0, offsets.length - 2);
  let result = 0;

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (offsets[middle + 1] >= target) {
      result = middle;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }

  return result;
}

function findLastVisibleIndex(offsets: number[], target: number) {
  let low = 0;
  let high = Math.max(0, offsets.length - 2);
  let result = high;

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (offsets[middle] <= target) {
      result = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  return result;
}
