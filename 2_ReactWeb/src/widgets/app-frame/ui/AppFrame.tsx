import type { PropsWithChildren } from "react";

import "./app-frame.css";

import { AppStatusBarProvider, useAppStatusBar } from "../model/appStatusBar";
import { AppPageZoomStatus } from "./AppPageZoomStatus";
import { AppStatusBar } from "./AppStatusBar";
import { SystemMetricsStatus } from "./SystemMetricsStatus";
import { WindowResizeHandles } from "../../window-resize-handles/ui/WindowResizeHandles";

export function AppFrame({ children, compact = false }: PropsWithChildren<{ compact?: boolean }>) {
  return (
    <AppStatusBarProvider>
      <AppFrameLayout compact={compact}>{children}</AppFrameLayout>
    </AppStatusBarProvider>
  );
}

function AppFrameLayout({ children, compact }: PropsWithChildren<{ compact: boolean }>) {
  const { statusBar } = useAppStatusBar();

  return (
    <main className="app-frame">
      <div className="app-frame__content">
        {children}
      </div>
      {!compact && <AppStatusBar
        content={statusBar}
        systemRight={(
          <>
            <AppPageZoomStatus />
            <SystemMetricsStatus />
          </>
        )}
      />}
      {!compact && <WindowResizeHandles />}
    </main>
  );
}
