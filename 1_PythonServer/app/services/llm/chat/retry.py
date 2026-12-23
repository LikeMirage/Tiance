"""Wait the conversation's configured interval between failed model requests."""
import asyncio


async def wait_for_upstream_retry(configured_seconds: int) -> None:
    if configured_seconds > 0:
        await asyncio.sleep(configured_seconds)
