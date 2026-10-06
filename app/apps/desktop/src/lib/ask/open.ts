// Bring the Ask panel forward (opening it if needed) and focus its composer.
// Used by the editor's selection toolbar, whose selection then rides along as
// context automatically: the editor keeps it while focus moves to the panel.

import { findPanelTab } from "../../layout/operations";
import { useLayoutStore } from "../../layout/store";
import { requestMobilePanel } from "../mobilePanels";
import { currentShellMode } from "../shellMode";
import { useAskStore } from "./store";

export function openAskPanel(): void {
  // The phone shell has no dock; it routes the panel to the Ask sheet/column.
  if (currentShellMode() !== "desktop") {
    requestMobilePanel("ask");
    useAskStore.getState().requestFocus();
    return;
  }
  const { layout, dispatch } = useLayoutStore.getState();
  const found = findPanelTab(layout, "ask");
  if (found) {
    dispatch({ type: "activate-tab", groupId: found.groupId, tabId: found.tab.id });
  } else {
    dispatch({ type: "open-panel", panelType: "ask", zone: "right" });
  }
  useAskStore.getState().requestFocus();
}

/**
 * Open the Review panel the same way, without toggling it closed. With an id,
 * that proposal becomes Review's active item.
 */
export function openReviewPanel(id?: string): void {
  if (id) useAskStore.getState().requestReview(id);
  if (currentShellMode() !== "desktop") {
    requestMobilePanel("review");
    return;
  }
  const { layout, dispatch } = useLayoutStore.getState();
  const found = findPanelTab(layout, "review");
  if (found) dispatch({ type: "activate-tab", groupId: found.groupId, tabId: found.tab.id });
  else dispatch({ type: "open-panel", panelType: "review", zone: "right" });
}
