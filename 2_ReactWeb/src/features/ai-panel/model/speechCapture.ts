import type { ProjectFileDragData } from "../../../entities/project/model/projectFileDragData";
import { uploadProjectUserFile } from "../../../services/project/uploadProjectUserFile";
import { openSpeechMicrophone, type MicrophonePermissionAnswer } from "../../desktop-shell/model/desktopMicrophone";

export type RecordingOrigin = { projectId: string; sessionId: string };
export type SpeechPhase = "starting" | "permission" | "recording" | "saving" | "error";
export type SpeechView = { phase: SpeechPhase; startedAt: number; error?: string; stream?: MediaStream; canRetry?: boolean };
type Capture = {
  origin: RecordingOrigin;
  view: SpeechView;
  cancelled: boolean;
  stopped: boolean;
  recorder?: MediaRecorder;
  stream?: MediaStream;
  request: AbortController;
  recording?: File;
  permission?: MicrophonePermissionAnswer;
};
const key = (project: string, session: string) => JSON.stringify([project, session]);

/** Owns each recording until delivery/cancellation, independent of which composer is visible. */
export class SpeechCapture {
  private captures = new Map<string, Capture>();
  private listeners = new Set<() => void>();
  constructor(
    private deliver: (origin: RecordingOrigin, file: ProjectFileDragData) => void,
    private upload = uploadProjectUserFile,
    private media = openSpeechMicrophone,
    private makeRecorder = (stream: MediaStream) => {
      const mimeType = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"]
        .find((type) => MediaRecorder.isTypeSupported(type));
      return new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    },
  ) {}

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private notify() { this.listeners.forEach((listener) => listener()); }
  get(project: string | null, session: string | null): SpeechView | null {
    return project && session ? this.captures.get(key(project, session))?.view ?? null : null;
  }
  private set(capture: Capture, phase: SpeechPhase, error?: string) {
    capture.view = { ...capture.view, phase, error, stream: phase === "recording" ? capture.stream : undefined,
      canRetry: phase === "error" && !!capture.recording };
    this.notify();
  }
  private remove(capture: Capture) {
    const id = key(capture.origin.projectId, capture.origin.sessionId);
    if (this.captures.get(id) === capture) this.captures.delete(id);
    this.notify();
  }
  private closeMicrophone(capture: Capture) {
    capture.stream?.getTracks().forEach((track) => track.stop());
  }

  async start(origin: RecordingOrigin) {
    const id = key(origin.projectId, origin.sessionId);
    if (this.captures.has(id)) return;
    // Release the previous microphone while its completed file is being saved.
    this.leave(null, null);
    const capture: Capture = { origin, view: { phase: "starting", startedAt: Date.now() },
      cancelled: false, stopped: false, request: new AbortController() };
    this.captures.set(id, capture);
    this.notify();
    try {
      capture.stream = await this.media(capture.request.signal, (answer) => {
        if (capture.cancelled || capture.stopped) { void answer(false); return; }
        capture.permission = answer;
        this.set(capture, "permission");
      });
      if (capture.cancelled || capture.stopped) {
        this.closeMicrophone(capture);
        this.remove(capture);
        return;
      }
      const recorder = this.makeRecorder(capture.stream);
      capture.recorder = recorder;
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = () => {
        if (capture.cancelled) return;
        capture.cancelled = true;
        this.closeMicrophone(capture);
        this.set(capture, "error", "录音失败，请检查麦克风权限和设备。");
      };
      recorder.onstop = () => {
        this.closeMicrophone(capture);
        if (capture.cancelled) return;
        if (!chunks.length) {
          this.set(capture, "error", "没有录到声音，请检查麦克风。");
          return;
        }
        const mime = (recorder.mimeType || chunks[0].type || "audio/webm").split(";")[0].toLowerCase();
        const extension = recordingExtensions[mime];
        if (!extension) {
          this.set(capture, "error", `不支持此录音格式：${mime}`);
          return;
        }
        const timestamp = new Date(capture.view.startedAt).toISOString().replace(/[:.]/g, "-");
        capture.recording = new File(chunks, `录音-${timestamp}-${crypto.randomUUID().slice(0, 8)}.${extension}`, { type: mime });
        void this.save(capture);
      };
      recorder.start(1000);
      capture.view.startedAt = Date.now();
      this.set(capture, "recording");
    } catch (error) {
      this.closeMicrophone(capture);
      if (capture.cancelled || capture.stopped) this.remove(capture);
      else this.set(capture, "error", error instanceof Error ? error.message : "无法使用麦克风。");
    }
  }

  stop(project: string, session: string) {
    const capture = this.captures.get(key(project, session));
    if (!capture || capture.stopped) return;
    capture.stopped = true;
    if (["starting", "permission"].includes(capture.view.phase)) {
      capture.request.abort();
      this.remove(capture);
      return;
    }
    if (capture.recorder?.state === "recording") {
      this.set(capture, "saving");
      capture.recorder.stop();
    }
  }

  leave(project: string | null, session: string | null) {
    for (const capture of this.captures.values()) {
      if (capture.origin.projectId !== project || capture.origin.sessionId !== session) {
        if (["starting", "permission", "recording"].includes(capture.view.phase)) {
          this.stop(capture.origin.projectId, capture.origin.sessionId);
        }
      }
    }
  }

  async allowMicrophone(project: string, session: string) {
    const capture = this.captures.get(key(project, session));
    if (!capture?.permission || capture.view.phase !== "permission") return;
    this.set(capture, "starting");
    try { await capture.permission(true); }
    catch (error) {
      if (!capture.cancelled && !capture.stopped) {
        this.set(capture, "error", error instanceof Error ? error.message : "麦克风授权失败，请重试。");
      }
    }
  }

  cancel(project: string, session: string) {
    const capture = this.captures.get(key(project, session));
    if (!capture || capture.view.phase === "saving") return;
    capture.cancelled = true;
    capture.request.abort();
    if (capture.recorder?.state === "recording") capture.recorder.stop();
    this.closeMicrophone(capture);
    this.remove(capture);
  }

  retry(project: string, session: string) {
    const capture = this.captures.get(key(project, session));
    if (capture?.view.phase === "error" && capture.recording) void this.save(capture);
  }

  private async save(capture: Capture) {
    if (!capture.recording) return;
    this.set(capture, "saving");
    const { projectId } = capture.origin;
    try {
      const uploaded = await this.upload(projectId, capture.recording);
      this.deliver(capture.origin, { projectId, kind: "file", name: uploaded.original_filename, path: uploaded.path });
      this.remove(capture);
    } catch (error) {
      this.set(capture, "error", error instanceof Error ? error.message : "录音保存失败。");
    }
  }
}

const recordingExtensions: Record<string, string> = {
  "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/wav": "wav",
  "video/mp4": "mp4", "video/webm": "webm",
};
