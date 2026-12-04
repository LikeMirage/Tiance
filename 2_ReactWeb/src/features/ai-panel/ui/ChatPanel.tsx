import { memo } from "react";

import { ChatPanelController } from "./ChatPanelController";
import "./ai-panel.css";

export type { ChatPanelSessionSelectionRequest } from "../model/chatSessionSelectionRequest";

export const ChatPanel = memo(ChatPanelController);
ChatPanel.displayName = "ChatPanel";
