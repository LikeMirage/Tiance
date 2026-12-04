import { Camera } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import "./styles/chat-camera.css";

type Props = { disabled?: boolean; onPhoto: (files: File[]) => Promise<void> };

export function ChatCameraButton({ disabled, onPhoto }: Props) {
  const [open, setOpen] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const hasPreview = typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
  const hasMobileCapture = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches &&
    "capture" in document.createElement("input");
  const available = hasPreview || hasMobileCapture;
  return <>
    <button type="button" className="ai-panel__speech-start" aria-label="拍照"
      title={available ? "用当前设备拍照" : "拍照需要 HTTPS 或本机访问"}
      disabled={disabled || !available} onClick={() => hasPreview ? setOpen(true) : picker.current?.click()}>
      <Camera size={18} aria-hidden="true" />
    </button>
    {!hasPreview && hasMobileCapture && <input hidden ref={picker} type="file" accept="image/*" capture="environment"
      onChange={event => {
        const photo = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (photo) void onPhoto([photo]);
      }} />}
    {open && <CameraDialog onPhoto={onPhoto} onClose={() => setOpen(false)} />}
  </>;
}

function CameraDialog({ onPhoto, onClose }: Pick<Props, "onPhoto"> & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState(false);
  const [taking, setTaking] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const modal = dialog.current!;
    const preview = video.current!;
    modal.showModal();
    let disposed = false;
    let stream: MediaStream | undefined;
    const stop = () => {
      stream?.getTracks().forEach(track => track.stop());
      if (preview.srcObject === stream) preview.srcObject = null;
    };
    const leave = () => modal.close();
    const hide = () => { if (document.hidden) leave(); };
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", hide);
    void navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false })
      .then(async acquired => {
        stream = acquired;
        if (disposed || !modal.open) { stop(); return; }
        preview.srcObject = acquired;
        await preview.play();
      }).catch((cause: unknown) => {
        if (disposed) return;
        stop();
        setReady(false);
        const name = cause instanceof DOMException ? cause.name : "";
        setError(name === "NotAllowedError" ? "摄像头权限未开启，请在当前设备允许访问摄像头。"
          : name === "NotFoundError" ? "当前设备没有可用的摄像头。" : "无法启动当前设备的摄像头，请检查是否被其他应用占用。");
      });
    return () => {
      disposed = true;
      stop();
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", hide);
    };
  }, []);

  async function takePhoto() {
    const preview = video.current;
    if (!preview?.videoWidth || !preview.videoHeight || taking) return;
    setTaking(true);
    try {
      const canvas = document.createElement("canvas");
      canvas.width = preview.videoWidth;
      canvas.height = preview.videoHeight;
      const context = canvas.getContext("2d");
      if (!context) throw new Error();
      context.drawImage(preview, 0, 0);
      const jpeg = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", 0.92));
      if (!dialog.current?.open) return;
      if (!jpeg) throw new Error();
      const name = "拍照-" + new Date().toISOString().replace(/[:.]/g, "-") + ".jpg";
      void onPhoto([new File([jpeg], name, { type: jpeg.type })]);
      dialog.current.close();
    } catch {
      if (dialog.current?.open) { setError("未能保存照片，请重新拍摄。"); setTaking(false); }
    }
  }
  return <dialog ref={dialog} className="chat-camera" aria-label="用当前设备拍照" onClose={onClose}>
    <video ref={video} playsInline muted autoPlay onLoadedData={() => setReady(true)} />
    {error ? <p role="alert">{error}</p> : !ready && <p role="status">正在打开摄像头…</p>}
    <div className="chat-camera__actions">
      <button type="button" onClick={() => dialog.current?.close()}>取消</button>
      <button type="button" disabled={!ready || taking} onClick={() => void takePhoto()}>拍照并添加</button>
    </div>
  </dialog>;
}
