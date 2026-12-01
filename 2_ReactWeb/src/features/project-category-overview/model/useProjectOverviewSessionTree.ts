import { useMemo } from "react";
import type { ProjectOverviewItem } from "../../../entities/project/model/project";
import { buildProjectOverviewSessionTree } from "./projectOverviewSessionTree";
import { getDisplaySessionUsage, type LiveUsageBySessionKey } from "./projectOverviewUsage";

export function useProjectOverviewSessionTree(item: ProjectOverviewItem | null, liveUsage: LiveUsageBySessionKey) {
  const projectId = item?.project.project_id;
  const sessions = item?.sessions;
  const relations = item?.session_relations;
  const displaySessions = useMemo(() => projectId && sessions
    ? sessions.map(session => ({ ...session, displayUsage: getDisplaySessionUsage(projectId, session, liveUsage) }))
    : [], [projectId, sessions, liveUsage]);
  const sessionTree = useMemo(() => buildProjectOverviewSessionTree(displaySessions, relations ?? []),
    [displaySessions, relations]);
  return { displaySessions, sessionTree };
}
