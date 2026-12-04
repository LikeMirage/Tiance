"""Exercise the channel's actual wire framing with the embedded runtime on loopback."""
import asyncio
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]


async def exchange():
    sys.path.insert(0, str(ROOT / "3_PyWebView/gateway"))
    import main  # sets up the embedded gateway import paths
    from websockets.asyncio.server import serve

    request = b"request" * 29000
    response = b"response" * 50000
    finished = asyncio.Future()

    async def desktop(reader, writer):
        try:
            assert await reader.readexactly(len(request)) == request
            writer.write(response)
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    async def cloud(ws):
        try:
            assert ws.request.path == "/_tiance/channel/" + "a" * 32
            for index in range(0, len(request), 32768):
                await ws.send(request[index:index + 32768])
            data = bytearray()
            async for frame in ws:
                if frame == "eof":
                    break
                assert isinstance(frame, bytes) and 0 < len(frame) <= 32768
                data.extend(frame)
            assert data == response
            await ws.send("received")
            finished.set_result(None)
        except Exception as exc:
            finished.set_exception(exc)

    async with await asyncio.start_server(desktop, "127.0.0.1", 0) as private, serve(cloud, "127.0.0.1", 0) as public:
        connector = main.Relay(None, private.sockets[0].getsockname()[1],
                               base=f"http://127.0.0.1:{public.sockets[0].getsockname()[1]}")
        async with asyncio.timeout(8):
            await connector.channel("a" * 32, {})
            await finished


def test_channel_framing_and_final_acknowledgement():
    subprocess.run([str(ROOT / "runtime/python/py313/python.exe"), "-B", __file__], check=True, timeout=20)


if __name__ == "__main__":
    asyncio.run(exchange())
