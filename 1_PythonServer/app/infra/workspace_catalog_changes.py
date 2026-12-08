"""Cross-client list invalidations. No message bodies, drafts, or per-token events."""
import asyncio
from contextlib import asynccontextmanager
from threading import Lock
from uuid import uuid4


class WorkspaceCatalogChanges:
    def __init__(self):
        self._lock = Lock()
        self._subscribers = set()
        self._catalog_revision = uuid4().hex
        self._selection = None

    @property
    def selection(self):
        with self._lock:
            return self._selection

    @property
    def catalog_revision(self):
        with self._lock:
            return self._catalog_revision

    @asynccontextmanager
    async def subscribe(self):
        queue = asyncio.Queue(maxsize=1)
        entry = (asyncio.get_running_loop(), queue)
        with self._lock:
            self._subscribers.add(entry)
        try:
            yield queue
        finally:
            with self._lock:
                self._subscribers.discard(entry)

    def publish(self, project_id=None):
        self._publish("catalog" if project_id is None else "project", project_id)

    def publish_selection(self, selection):
        self._publish("selection", selection)

    def publish_draft(self, project_id, session_id, origin=None):
        self._publish("draft", (project_id, session_id, origin))

    def _publish(self, kind, value):
        with self._lock:
            if kind == "selection":
                self._selection = value
            if kind == "catalog":
                self._catalog_revision = uuid4().hex
            for loop, queue in self._subscribers:
                try:
                    loop.call_soon_threadsafe(self._offer, queue, kind, value)
                except RuntimeError:
                    pass

    @staticmethod
    def _offer(queue, kind, value):
        item = queue.get_nowait() if not queue.empty() else {
            'kind': 'changed', 'catalog': False, 'projects': [], 'reset': False,
        }
        if kind == "selection":
            item["selection"] = value
        elif kind == "draft":
            if not item.get("refresh_drafts"):
                drafts = item.setdefault("drafts", {})
                drafts.setdefault(value[0], {})[value[1]] = value[2]
                if sum(map(len, drafts.values())) > 128:
                    item.pop("drafts")
                    item["refresh_drafts"] = True
        elif kind == "catalog":
            item['catalog'] = True
        elif not item['reset'] and value not in item['projects']:
            item['projects'].append(value)
            if len(item['projects']) > 128:
                item.update(reset=True, projects=[])
        queue.put_nowait(item)


workspace_catalog_changes = WorkspaceCatalogChanges()


async def workspace_catalog_events():
    async with workspace_catalog_changes.subscribe() as changes:
        # Subscribe first, then reconcile: mutations during a snapshot aren't lost.
        yield {'kind': 'ready', 'catalog_revision': workspace_catalog_changes.catalog_revision,
               'selection': workspace_catalog_changes.selection}
        while True:
            event = await changes.get()
            await asyncio.sleep(0.15)
            if not changes.empty():
                newer = changes.get_nowait()
                if "selection" in newer:
                    event["selection"] = newer["selection"]
                if newer.get("refresh_drafts") or event.get("refresh_drafts"):
                    event["refresh_drafts"] = True
                    event.pop("drafts", None)
                for pid, drafts in newer.get("drafts", {}).items():
                    if not event.get("refresh_drafts"):
                        event.setdefault("drafts", {}).setdefault(pid, {}).update(drafts)
                event['catalog'] |= newer['catalog']
                event['reset'] |= newer['reset']
                event['projects'] = sorted(set(event['projects']) | set(newer['projects']))
                if len(event['projects']) > 128:
                    event['reset'] = True
                if event['reset']:
                    event['projects'] = []
            yield event
