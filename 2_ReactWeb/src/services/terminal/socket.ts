import { isFinished, type Session } from "../../entities/terminal/model/terminal";
import { terminalApi } from "./api";

type Sink = {
  write: (data: Uint8Array, onConsumed: () => void) => void;
  status: (state: Session) => void;
  notice: (message: string) => void;
};

const encoder = new TextEncoder();
// Transport limits only. Only one output frame is pending in xterm at a time.
const INPUT_FRAME = 32 * 1024;
const INPUT_BACKLOG = 1024 * 1024;

export function connectTerminal(item: Session, sink: Sink) {
  let stopped = false, finished = false, pending = false, offset = 0;
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dimensions: { cols: number; rows: number } | undefined;
  let inputEnabled = false;
  let verified = false;

  function reject(ws: WebSocket, message: string) {
    stopped = true;
    sink.notice(message);
    ws.close();
  }

  function control(packet: object) {
    if (verified && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(packet));
  }

  function attach() {
    if (stopped || finished) return;
    if (pending) return; // write callback resumes at the committed byte offset
    socket = terminalApi.socket(item, offset);
    verified = false;
    const ws = socket;
    ws.binaryType = "arraybuffer";
    ws.onmessage = (event) => {
      if (stopped || socket !== ws) return;
      if (event.data instanceof ArrayBuffer) {
        if (!verified) return reject(ws, "尚未确认终端身份，已停止连接。");
        const data = new Uint8Array(event.data);
        pending = true;
        sink.write(data, () => {
          if (stopped) return;
          pending = false;
          offset += data.byteLength;
          if (ws.readyState === WebSocket.OPEN) control({ type: "ack", offset });
          else if (!socket && !timer) retry();
        });
      } else {
        const state = JSON.parse(event.data) as Session;
        if (state.id !== item.id || state.run_id !== item.run_id || state.project_id !== item.project_id) {
          return reject(ws, "终端已关闭或身份发生变化，请刷新列表。");
        }
        if (!verified) {
          verified = true;
          if (dimensions && !isFinished(state)) control({ type: "resize", ...dimensions });
          sink.notice("");
        }
        inputEnabled = state.phase === "running";
        finished = isFinished(state) && state.size === offset;
        sink.status(state);
      }
    };
    ws.onclose = event => {
      if (stopped || finished || socket !== ws) return;
      socket = undefined;
      inputEnabled = false;
      if (event.code === 1008 || (!verified && event.code === 1000)) {
        stopped = true;
        sink.notice(event.reason || "终端已关闭或访问失效，请刷新列表。");
        return;
      }
      sink.notice("终端连接中断，正在恢复已接收的位置。输入不会自动重发。");
      if (!pending) retry();
    };
  }

  function retry() {
    // Reconnect the viewer only. Never replay a launch or keyboard input.
    timer = setTimeout(() => { timer = undefined; attach(); }, 1200);
  }

  attach();
  return {
    input(text: string) {
      if (finished || stopped) return;
      if (socket?.readyState !== WebSocket.OPEN || !inputEnabled) {
        sink.notice("终端尚未就绪，本次输入未发送。");
        return;
      }
      const data = encoder.encode(text);
      if (socket.bufferedAmount + data.byteLength > INPUT_BACKLOG) {
        sink.notice("待发送输入超过 1 MiB，本次输入未发送，请分段粘贴。");
        return;
      }
      sink.notice("");
      for (let pos = 0; pos < data.length; pos += INPUT_FRAME) {
        socket.send(data.subarray(pos, pos + INPUT_FRAME));
      }
    },
    resize(cols: number, rows: number) {
      dimensions = { cols, rows };
      control({ type: "resize", ...dimensions });
    },
    dispose() {
      stopped = true;
      if (timer) clearTimeout(timer);
      socket?.close();
    },
  };
}
