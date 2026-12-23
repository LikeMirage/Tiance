import { EdgeScrollbar } from "@/shared/ui/edge-scrollbar";
import { useI18n } from "@/shared/i18n";
import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { useDocumentReadingScroll } from "../../../entities/editor/model/documentReadingState";
import { useDocumentRevealRequest } from "../../../entities/editor/model/documentRevealContext";
import { DocumentRevealError, resolveTextReveals } from "../../../entities/editor/model/documentReveal";
import { findReferenceTextSelection } from "../model/referenceTextSelection";

import type { DocumentLanguage, EditorSnapshot } from "../../../entities/editor/model/editorDocument";
import { createEditorExtensions } from "./editor-config";
import { needsPlainTextMode } from "../../file-preview/model/previewPolicy";
import { useDocumentMarks } from "../model/DocumentMarksContext";
import { anchorSelection, type DocumentMark } from "../model/documentMarks";
import { sourceMarksField, sourceMarkDecorations } from "./sourceMarks";
import "./editor.css";
import "./documentMarks.css";

export type CodeEditorTextSelectionContextMenu = {
  marks?: DocumentMark[];
  finishMark?: () => void;
  content: string;
  endLine: number;
  startLine: number;
  x: number;
  y: number;
};

type CodeEditorProps = {
  snapshotRef?: Ref<EditorSnapshot>;
  tabId?: string;
  languageId: DocumentLanguage;
  onChange: (value: string) => void;
  onDirty?: () => void;
  onSave?: (value: string) => void;
  saveCommandRef?: Ref<() => void>;
  onScrollerReady?: (scroller: HTMLElement | null) => void;
  onScroll?: (scroller: HTMLElement) => void;
  onTextSelectionContextMenu?: (selection: CodeEditorTextSelectionContextMenu) => void;
  readOnly?: boolean;
  value: string;
};

const CHANGE_COMMIT_DELAY_MS = 220;

export function CodeEditor({
  snapshotRef, tabId,
  value,
  languageId,
  onChange,
  onDirty,
  onSave,
  saveCommandRef,
  onScrollerReady,
  onScroll,
  onTextSelectionContextMenu,
  readOnly,
}: CodeEditorProps) {
  const { t } = useI18n();
  const scrollId = useId();
  const markState = useDocumentMarks();
  const marksRef = useRef(markState);
  marksRef.current = markState;
  const removeMark = useMemo(() => (id: string) => { void marksRef.current?.change({ remove: [id] }); }, []);
  const plainTextMode = useMemo(() => needsPlainTextMode(value), [value]);
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const scrollRef = useRef<HTMLElement | null>(null);
  const [editorReady, setEditorReady] = useState(false);
  const stopReadingRestore = useDocumentReadingScroll("source", scrollRef, editorReady);
  const revealRequest = useDocumentRevealRequest();
  const onChangeRef = useRef(onChange);
  const onDirtyRef = useRef(onDirty);
  const onSaveRef = useRef(onSave);
  const onScrollerReadyRef = useRef(onScrollerReady);
  const onScrollRef = useRef(onScroll);
  const onTextSelectionContextMenuRef = useRef(onTextSelectionContextMenu);
  const langCompartmentRef = useRef(new Compartment());
  const pendingChangeTimerRef = useRef<number | null>(null);
  const lastCommittedValueRef = useRef(value);
  const applyingExternalValueRef = useRef(false);

  onChangeRef.current = onChange;
  onDirtyRef.current = onDirty;
  onSaveRef.current = onSave;
  onScrollerReadyRef.current = onScrollerReady;
  onScrollRef.current = onScroll;
  onTextSelectionContextMenuRef.current = onTextSelectionContextMenu;

  const flushPendingChange = () => {
    const view = viewRef.current;
    const hadPendingChange = pendingChangeTimerRef.current !== null;
    if (pendingChangeTimerRef.current !== null) {
      window.clearTimeout(pendingChangeTimerRef.current);
      pendingChangeTimerRef.current = null;
    }
    if (!view) return lastCommittedValueRef.current;

    const nextValue = view.state.doc.toString();
    if (hadPendingChange || nextValue !== lastCommittedValueRef.current) {
      lastCommittedValueRef.current = nextValue;
      onChangeRef.current(nextValue);
    }
    return nextValue;
  };

  const scheduleChangeCommit = () => {
    if (pendingChangeTimerRef.current !== null) {
      window.clearTimeout(pendingChangeTimerRef.current);
    }
    pendingChangeTimerRef.current = window.setTimeout(() => {
      flushPendingChange();
    }, CHANGE_COMMIT_DELAY_MS);
  };

  const saveCurrentDocument = () => {
    const nextValue = flushPendingChange();
    onSaveRef.current?.(nextValue);
  };
  useImperativeHandle(saveCommandRef, () => saveCurrentDocument);
  useImperativeHandle(snapshotRef, () => ({
    tabId: tabId ?? "",
    read: () => {
      if (!viewRef.current) throw new Error("编辑器尚未就绪。");
      return flushPendingChange();
    },
  }));

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        if (applyingExternalValueRef.current) return;
        onDirtyRef.current?.();
        scheduleChangeCommit();
      }
    });

    const state = EditorState.create({
      doc: value,
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        langCompartmentRef.current.of(createEditorExtensions(languageId, { readOnly, plainTextMode, onSave: saveCurrentDocument })),
        sourceMarksField,
        updateListener,
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;
    view.scrollDOM.id = scrollId;
    view.scrollDOM.classList.add("edge-scroll-viewport");
    scrollRef.current = view.scrollDOM;
    setEditorReady(true);
    onScrollerReadyRef.current?.(view.scrollDOM);

    const handleScroll = () => onScrollRef.current?.(view.scrollDOM);
    const handleContextMenu = (event: MouseEvent) => {
      const selectionHandler = onTextSelectionContextMenuRef.current;
      if (!selectionHandler) return;
      const selectedRanges = view.state.selection.ranges.filter((range) => !range.empty);
      if (selectedRanges.length === 0) return;

      const from = Math.min(...selectedRanges.map((range) => range.from));
      const to = Math.max(...selectedRanges.map((range) => range.to));
      const content = selectedRanges
        .map((range) => view.state.sliceDoc(range.from, range.to))
        .join("\n");
      if (!content) return;

      event.preventDefault();
      event.stopPropagation();
      const selection = view.state.selection;
      const text = marksRef.current ? view.state.doc.toString() : null;
      selectionHandler({
        finishMark: () => {
          if (view.dom.isConnected && view.state.selection.eq(selection)) {
            view.dispatch({ selection: EditorSelection.cursor(selection.main.head) });
          }
        },
        marks: text === null ? undefined : selectedRanges.map(range => anchorSelection(text, range, "source")),
        content,
        endLine: view.state.doc.lineAt(to).number,
        startLine: view.state.doc.lineAt(from).number,
        x: event.clientX,
        y: event.clientY,
      });
    };
    const handleBlur = () => {
      if (pendingChangeTimerRef.current !== null) {
        flushPendingChange();
      }
    };
    view.scrollDOM.addEventListener("scroll", handleScroll, { passive: true });
    view.dom.addEventListener("contextmenu", handleContextMenu);
    view.contentDOM.addEventListener("blur", handleBlur, true);

    return () => {
      if (pendingChangeTimerRef.current !== null) {
        flushPendingChange();
      }
      view.scrollDOM.removeEventListener("scroll", handleScroll);
      view.dom.removeEventListener("contextmenu", handleContextMenu);
      view.contentDOM.removeEventListener("blur", handleBlur, true);
      onScrollerReadyRef.current?.(null);
      view.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync external value changes (tab switching, file loading)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const committedValue =
      pendingChangeTimerRef.current !== null ? flushPendingChange() : lastCommittedValueRef.current;
    if (value !== committedValue) {
      const previous = view.state.doc.toString();
      let from = 0;
      while (from < previous.length && from < value.length && previous[from] === value[from]) from += 1;
      let oldEnd = previous.length;
      let newEnd = value.length;
      while (oldEnd > from && newEnd > from && previous[oldEnd - 1] === value[newEnd - 1]) {
        oldEnd -= 1;
        newEnd -= 1;
      }
      applyingExternalValueRef.current = true;
      const changes = view.state.changes({ from, to: oldEnd, insert: value.slice(from, newEnd) });
      view.dispatch({
        changes,
        effects: view.scrollSnapshot().map(changes),
      });
      applyingExternalValueRef.current = false;
      lastCommittedValueRef.current = value;
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !markState || !editorReady) return;
    const missing = sourceMarkDecorations(view, markState.marks, removeMark);
    if (missing.length && markState.saved && view.state.doc.toString() === value.replace(/\r\n?/g, "\n")) {
      void markState.change({ remove: missing });
    }
  }, [editorReady, markState, removeMark, value]);

  // Sync language / readOnly changes
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: langCompartmentRef.current.reconfigure(
        createEditorExtensions(languageId, { readOnly, plainTextMode, onSave: saveCurrentDocument }),
      ),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [languageId, readOnly, plainTextMode]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !editorReady || !revealRequest || revealRequest.signal.aborted
      || revealRequest.target.type === "pdf_page" || revealRequest.target.type === "reference_image") return;
    let frame = 0;
    try {
      const location = revealRequest.target.type === "reference_text"
        ? findReferenceTextSelection(view.state.doc, revealRequest.target.reference, languageId === "markdown")
        : resolveTextReveals(view.state.doc, revealRequest.target);
      if (!location) {
        view.dispatch({ selection: EditorSelection.cursor(view.state.selection.main.head) });
        revealRequest.complete({ type: "reference", selected: false });
        return;
      }
      const ranges = location.type === "text_selections" ? location.ranges : [location];
      const first = ranges[0];
      // CodeMirror sorts and merges overlapping ranges, while retaining the first input as primary.
      const selection = EditorSelection.create(ranges.map((range) => EditorSelection.range(range.from, range.to)), 0);
      const document = view.state.doc;
      stopReadingRestore();
      view.dispatch({
        selection,
        effects: EditorView.scrollIntoView(first.from + Math.floor((first.to - first.from) / 2), { y: "center" }),
      });
      view.focus();
      // Let CodeMirror finish viewport measurement and native selection drawing.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          if (revealRequest.signal.aborted) return;
          if (view.state.doc !== document || !view.state.selection.eq(selection)) {
            revealRequest.fail(new DocumentRevealError("SELECTION_CHANGED", "定位过程中内容或选区发生变化，请重试。"));
          } else revealRequest.complete(location);
        });
      });
    } catch (error) { revealRequest.fail(error); }
    return () => cancelAnimationFrame(frame);
  }, [editorReady, revealRequest, stopReadingRestore, languageId]);

  return <div className="code-editor-shell">
    <div ref={containerRef} className="code-editor" />
    {editorReady && <EdgeScrollbar scrollRef={scrollRef} scrollId={scrollId}
      label={t("common.scrollbar")} onUserScroll={stopReadingRestore} />}
  </div>;
}
