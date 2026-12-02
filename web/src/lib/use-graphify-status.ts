import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useDesktopReady } from "@/hooks/desktop-ready";
import { getDesktop } from "@/lib/desktop-api";
import type { GraphifyNodeStatus } from "@/types/desktop";
import { chatRouteSearch, type GraphView } from "@/lib/chat-route-search";

const EMPTY_HEALTH = {
  graphJson: null as boolean | null,
  needsUpdate: false,
  updating: false,
  error: null as string | null,
};

export function useGraphifyHealth() {
  const [health, setHealth] = useState(EMPTY_HEALTH);
  const desktopReady = useDesktopReady();
  const navigate = useNavigate();

  useEffect(() => {
    const api = getDesktop();
    if (!desktopReady || !api?.graphifyStatus) return;
    let requestId = 0;
    const refresh = async () => {
      const id = ++requestId;
      try {
        const result = await api.graphifyStatus!();
        if (id !== requestId) return;
        setHealth({
          graphJson: Boolean(result.graphJson),
          needsUpdate: Boolean(result.needsUpdate),
          updating: Boolean(result.updating),
          error: result.updateError || result.error || result.cliError || null,
        });
      } catch (error) {
        if (id === requestId)
          setHealth((current) => ({
            ...current,
            error: error instanceof Error ? error.message : String(error),
          }));
      }
    };
    void refresh();
    const offChanged = api.onGraphifyChanged?.(() => void refresh());
    const offWorkspace = api.onWorkspaceChanged?.(() => void refresh());
    return () => {
      requestId++;
      offChanged?.();
      offWorkspace?.();
    };
  }, [desktopReady]);

  const open = useCallback(
    (graphView: GraphView) =>
      void navigate({
        to: "/",
        search: (previous) => ({ ...chatRouteSearch(previous), graphView }),
      }),
    [navigate],
  );
  const openGraph = useCallback(() => open("graph"), [open]);
  const openStatusGraph = useCallback(
    (status?: GraphifyNodeStatus) => open(status ?? "status"),
    [open],
  );
  return { health, openGraph, openStatusGraph };
}
