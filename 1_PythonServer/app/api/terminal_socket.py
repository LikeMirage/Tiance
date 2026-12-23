"""Pull by byte position, one unacknowledged output frame per subscriber."""
import asyncio
from typing import Literal

from anyio import CancelScope
from fastapi import WebSocketDisconnect
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter


class Resize(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    type: Literal["resize"]
    cols: int = Field(ge=1, le=32767)
    rows: int = Field(ge=1, le=32767)


class Ack(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    type: Literal["ack"]
    offset: int = Field(ge=0)


CONTROL = TypeAdapter(Resize | Ack)


async def serve(socket, session, offset):
    await socket.accept()
    ack = asyncio.Event()
    expected = None

    async def receive():
        while True:
            message = await socket.receive()
            if message["type"] == "websocket.disconnect":
                return
            if message.get("bytes") is not None:
                await asyncio.to_thread(session.write, message["bytes"])
                continue
            control = CONTROL.validate_json(message["text"])
            if isinstance(control, Resize):
                await asyncio.to_thread(session.resize, control.cols, control.rows)
            elif expected is not None and control.offset == expected:
                ack.set()
            else:
                raise ValueError("终端数据确认位置有误")

    async def send(cursor):
        nonlocal expected
        if not 0 <= cursor <= session.output.size:
            raise ValueError("终端记录无法从指定位置恢复")
        previous = None
        while True:
            session.changed.clear()
            state = session.snapshot()
            # Bind the viewer to the run before transmitting even a completed replay.
            if previous is None or previous["phase"] != state["phase"]:
                await socket.send_json(state)
                previous = state
            if cursor < state["size"]:
                frame = await asyncio.to_thread(session.output.read, cursor)
                if not frame:
                    raise OSError("无法读取完整终端输出")
                expected = cursor + len(frame)
                ack.clear()
                await socket.send_bytes(frame)
                await ack.wait()
                cursor, expected = expected, None
                continue
            if session.done.is_set() and cursor == session.output.size:
                # Completion is confirmed only after the last frame was consumed.
                await socket.send_json(session.snapshot())
                await socket.close()
                return
            await session.changed.wait()

    tasks = (asyncio.create_task(receive()), asyncio.create_task(send(offset)))
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    except (WebSocketDisconnect, ConnectionError):
        pass
    except (ValueError, OSError):
        await socket.close(code=1008, reason="终端连接或输入失败，请检查进程状态后重新连接")
    finally:
        # A client disconnect can cancel the enclosing ASGI scope while either
        # task is unwinding. Always join both, without touching the process.
        with CancelScope(shield=True):
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
