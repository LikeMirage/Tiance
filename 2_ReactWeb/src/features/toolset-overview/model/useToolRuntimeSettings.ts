import { useState } from "react";

import type { ToolFolder, ToolRuntimeSwitches } from "../../../entities/tool/model/toolset";
import { publishToolCatalogChange } from "../../../entities/tool/model/toolCatalogEvents";
import { updateToolFolderRuntimeSettings } from "../../../services/tools/updateToolFolderRuntimeSettings";

export function useToolRuntimeSettings() {
  const [pending, setPending] = useState(new Map<string, ToolRuntimeSwitches>());
  const [error, setError] = useState<string | null>(null);

  async function updateSetting(folder: ToolFolder, settings: ToolRuntimeSwitches, key: keyof ToolRuntimeSwitches) {
    const folderId = folder.project_id;
    const value = !settings[key];
    setPending((current) => new Map(current).set(folderId, { ...settings, [key]: value }));
    setError(null);
    try {
      const { enabled, dynamic, parallel } = await updateToolFolderRuntimeSettings(
        folder.category_id, folderId, { [key]: value },
      );
      publishToolCatalogChange({
        kind: "metadata",
        toolsetId: folder.category_id,
        folderId,
        runtimeSettings: { enabled, dynamic, parallel },
      });
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "工具运行设置保存失败。");
    } finally {
      setPending((current) => {
        const next = new Map(current);
        next.delete(folderId);
        return next;
      });
    }
  }

  return { error, pending, updateSetting };
}
