from dataclasses import replace
from datetime import UTC, datetime

import pytest

from app.domain.llm.usage import LlmUsageSummary
from app.domain.project import Project, ProjectCategory
from app.domain.project.project_conversation import (
    ProjectConversationSession,
    ProjectConversationSessionSettings,
    ProjectConversationSessionState,
)
from app.infra.projects.project_storage import ProjectRootUnavailableError
from app.repositories.project.conversation_repository import ProjectConversationRepository
from app.schemas.project.projects import ProjectCategoryOverviewResponse
from app.services.project.project_category_overview import ProjectCategoryOverviewService
from app.services.project.project_conversations import ProjectConversationService


def test_project_category_overview_counts_sessions_and_usage(tmp_path):
    now = datetime.now(UTC).isoformat()
    project_root = tmp_path / "project"
    project_root.mkdir()

    category = ProjectCategory(
        category_id="cat-1",
        name="分类 1",
        is_default=False,
        sort_order=0,
        created_at=now,
        updated_at=now,
    )
    project = Project(
        project_id="project-1",
        name="项目 1",
        root_path=str(project_root),
        category_id=category.category_id,
        is_default=False,
        sort_order=0,
        created_at=now,
        updated_at=now,
    )
    sessions = (
        _session("session-1", 1, "运行中", 2, now),
        _session("session-2", 2, "空闲", 0, now),
        _session("session-3", 3, "异常", 1, now),
    )
    states = {
        "session-1": _state("session-1", "running", now),
        "session-3": _state("session-3", "error", now),
    }
    service = ProjectCategoryOverviewService(
        _FakeProjectService(category, (project,)),
        _FakeConversationService(sessions, active_session_id="session-1", states=states),
        _FakeUsageService({
            "session-1": _usage(total_tokens=100, prompt_tokens=80, completion_tokens=20),
            "session-3": _usage(total_tokens=15, prompt_tokens=10, completion_tokens=5),
        }),
    )

    overview = service.get_category_overview(category.category_id)

    assert overview.project_count == 1
    assert overview.session_count == 3
    assert overview.active_session_count == 1
    assert overview.idle_session_count == 1
    assert overview.error_session_count == 1
    assert overview.projects[0].active_session_id == "session-1"
    assert all(session.pinned is False for session in overview.projects[0].sessions)
    assert overview.projects[0].usage.total_tokens == 115
    assert [session.runtime_status for session in overview.projects[0].sessions] == [
        "running",
        "idle",
        "error",
    ]
    assert [session.usage.total_tokens for session in overview.projects[0].sessions] == [
        100,
        0,
        15,
    ]


def test_category_keeps_other_sessions_when_external_folder_moves_and_returns(tmp_path):
    now = datetime.now(UTC).isoformat()
    category = ProjectCategory("cat", "分类", False, 0, now, now)
    folder = tmp_path / "external"
    folder.mkdir()
    external = Project("external", "外部项目", str(folder), False, 0, now, now, category.category_id)
    other_folder = tmp_path / "other"
    other_folder.mkdir()
    other = replace(external, project_id="other", name="其他项目", root_path=str(other_folder))
    projects = _FakeProjectService(category, (external, other))
    repository = ProjectConversationRepository(projects)
    for project in (external, other):
        repository.create_session(project.project_id, title=project.name, provider_id=None,
                                  model_id=None, reasoning_mode=None)
    service = ProjectCategoryOverviewService(projects, ProjectConversationService(repository), _FakeUsageService({}))

    moved = folder.rename(tmp_path / "moved")
    response = ProjectCategoryOverviewResponse.from_domain(service.get_category_overview(category.category_id))
    assert (response.project_count, response.session_count) == (2, 1)
    unavailable, available = response.projects
    assert unavailable.root_unavailable and unavailable.project.root_path == str(folder)
    assert not available.root_unavailable and available.sessions[0].title == other.name
    with pytest.raises(ProjectRootUnavailableError):
        service.get_project_overview(external.project_id)
    assert not folder.exists()

    moved.rename(folder)
    restored = service.get_category_overview(category.category_id)
    assert restored.session_count == 2
    assert not restored.projects[0].root_unavailable
    assert restored.projects[0].sessions[0].title == external.name


class _FakeProjectService:
    def __init__(self, category: ProjectCategory, projects: tuple[Project, ...]) -> None:
        self._category = category
        self._projects = projects

    def list_project_categories(self) -> tuple[ProjectCategory, ...]:
        return (self._category,)

    def list_projects(self) -> tuple[Project, ...]:
        return self._projects

    def get_project(self, project_id: str) -> Project | None:
        return next((p for p in self._projects if p.project_id == project_id), None)


class _FakeConversationService:
    def __init__(
        self,
        sessions: tuple[ProjectConversationSession, ...],
        *,
        active_session_id: str | None,
        states: dict[str, ProjectConversationSessionState],
    ) -> None:
        self._active_session_id = active_session_id
        self._sessions = sessions
        self._states = states

    def get_overview_data(
        self,
        _project_id: str,
    ) -> tuple[
        tuple[ProjectConversationSession, ...],
        tuple,
        str | None,
        dict[str, ProjectConversationSessionState],
    ]:
        return self._sessions, (), self._active_session_id, self._states


class _FakeUsageService:
    def __init__(self, usage_by_session: dict[str, LlmUsageSummary]) -> None:
        self._usage_by_session = usage_by_session

    def get_session_totals(
        self,
        *,
        project_id: str,
        session_ids: tuple[str, ...],
    ) -> dict[str, LlmUsageSummary]:
        return {
            session_id: self._usage_by_session[session_id]
            for session_id in session_ids
            if session_id in self._usage_by_session
        }

    def get_projects_session_totals(self, project_sessions):
        return {
            project_id: self.get_session_totals(project_id=project_id, session_ids=session_ids)
            for project_id, session_ids in project_sessions.items()
        }


def _session(
    session_id: str,
    sequence_number: int,
    title: str,
    message_count: int,
    timestamp: str,
) -> ProjectConversationSession:
    return ProjectConversationSession(
        session_id=session_id,
        sequence_number=sequence_number,
        title=title,
        provider_id="deepseek",
        model_id="deepseek-v4-flash",
        reasoning_mode=None,
        manual_title=False,
        settings=ProjectConversationSessionSettings(),
        created_at=timestamp,
        updated_at=timestamp,
        message_count=message_count,
    )


def _usage(
    *,
    total_tokens: int,
    prompt_tokens: int,
    completion_tokens: int,
) -> LlmUsageSummary:
    return LlmUsageSummary(
        provider_id=None,
        provider_display_name=None,
        model_id=None,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=total_tokens,
        reasoning_tokens=0,
        prompt_cache_hit_tokens=0,
        prompt_cache_miss_tokens=0,
        cost_amount=0,
        cost_currency=None,
        record_count=1,
    )


def _state(
    session_id: str,
    runtime_status: str,
    timestamp: str,
) -> ProjectConversationSessionState:
    return ProjectConversationSessionState(
        session_id=session_id,
        runtime_status=runtime_status,
        draft="",
        references=[],
        updated_at=timestamp,
    )
