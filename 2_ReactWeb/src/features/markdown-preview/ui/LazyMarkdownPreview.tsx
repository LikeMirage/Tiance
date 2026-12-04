import { lazy, Suspense, type ComponentType } from "react";

import { LoadingStrip } from "../../../shared/ui/loading-strip";
import { useContentLoadingTask } from "../../../shared/lib/contentReadiness";
import type { MarkdownPreviewProps } from "./MarkdownPreview";

const MarkdownPreviewImpl = lazy<ComponentType<MarkdownPreviewProps>>(async () => {
  const load = async () => ({ default: (await import("./MarkdownPreview")).MarkdownPreview });
  try {
    return await load();
  } catch (error) {
    // A browser may retain a failed module in this document's module map.
    // Retry a network load once; leave a document reload under the reader's control.
    if (error instanceof TypeError && /fetch|network|load/i.test(error.message)) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      try { return await load(); } catch (retryError) { error = retryError; }
    }
    console.warn("Markdown preview could not load.", error);
    return { default: MarkdownTextFallback };
  }
});

function MarkdownTextFallback({ content }: MarkdownPreviewProps) {
  return <div className="markdown-preview">
    <small>排版组件未能加载，暂时显示原文。 <button type="button" onClick={() => window.location.reload()}>重新加载页面</button></small>
    <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", font: "inherit" }}>{content}</pre>
  </div>;
}

export function LazyMarkdownPreview(props: MarkdownPreviewProps) {
  return (
    <Suspense fallback={<MarkdownPreviewLoading isConversationContent={props.renderStrategy === "responsive"} />}>
      <MarkdownPreviewImpl {...props} />
    </Suspense>
  );
}

function MarkdownPreviewLoading({ isConversationContent }: { isConversationContent: boolean }) {
  useContentLoadingTask(isConversationContent);
  if (isConversationContent) return null;
  return (
    <LoadingStrip
      ariaLabel="正在加载 Markdown 预览"
      className="markdown-preview--loading"
      mode="fill"
      visual="ring"
    />
  );
}
