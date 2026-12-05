import { useEffect, useRef, useSyncExternalStore } from "react";
import { SpeechCapture, type RecordingOrigin } from "./speechCapture";
import type { ProjectFileDragData } from "../../../entities/project/model/projectFileDragData";

export function useSpeechInput(projectId: string | null, sessionId: string | null,
  attach: (origin: RecordingOrigin, file: ProjectFileDragData) => void, isActive = true) {
  const attachRef = useRef(attach);
  attachRef.current = attach;
  const managerRef = useRef<SpeechCapture | null>(null);
  if (!managerRef.current) managerRef.current = new SpeechCapture((origin, file) => attachRef.current(origin, file));
  const manager = managerRef.current;
  const view = useSyncExternalStore(manager.subscribe, () => manager.get(projectId, sessionId));
  useEffect(() => { manager.leave(isActive ? projectId : null, isActive ? sessionId : null); }, [manager, projectId, sessionId, isActive]);
  useEffect(() => () => { manager.leave(null, null); }, [manager]);
  return {
    view,
    available: !!projectId && !!sessionId && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined",
    start: () => {
      if (projectId && sessionId) void manager.start({ projectId, sessionId });
    },
    stop: () => { if (projectId && sessionId) manager.stop(projectId, sessionId); },
    allowMicrophone: () => { if (projectId && sessionId) void manager.allowMicrophone(projectId, sessionId); },
    cancel: () => { if (projectId && sessionId) manager.cancel(projectId, sessionId); },
    retry: () => { if (projectId && sessionId) manager.retry(projectId, sessionId); },
  };
}

export type SpeechInputState = ReturnType<typeof useSpeechInput>;
