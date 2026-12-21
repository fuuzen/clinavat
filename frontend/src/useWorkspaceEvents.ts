import {
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { errorText } from "./api";
import { loadSiteSettings } from "./site/store";
import type { Notice } from "./components/AppNotices";
import type { MaintenanceState, PoolEvent, SlotUsage, ToolEvent, Turn } from "./types";
import { receiveSlotUsage } from "./useSlotUsage";
const streamStallTimeout = 60_000;
interface EventOptions {
  userId?: string;
  selectedSessionRef: RefObject<string>;
  refresh: () => Promise<void>;
  refreshApprovals: () => Promise<void>;
  reloadMessages: (id: string) => Promise<void>;
  receiveTurn: (turn: Turn) => void;
  receiveMaintenance: (maintenance: MaintenanceState) => void;
  notify: (message: string, kind?: Notice["kind"]) => void;
  setStreamConnected: Dispatch<SetStateAction<boolean>>;
  setStreaming: Dispatch<SetStateAction<string>>;
  setTools: Dispatch<SetStateAction<ToolEvent[]>>;
  setInspectorRefresh: Dispatch<SetStateAction<number>>;
}
export function useWorkspaceEvents({
  userId,
  selectedSessionRef,
  refresh,
  refreshApprovals,
  reloadMessages,
  receiveTurn,
  receiveMaintenance,
  notify,
  setStreamConnected,
  setStreaming,
  setTools,
  setInspectorRefresh,
}: EventOptions) {
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  useEffect(() => {
    if (!userId) return;
    void refreshApprovals();
    let source: EventSource;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let reloadTimer: ReturnType<typeof setTimeout> | undefined;
    let reloadTargetSession = "";
    let hasConnected = false;
    function scheduleReloadMessages(sessionId: string, reportErrors = false) {
      if (!sessionId) return;
      reloadTargetSession = sessionId;
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        reloadTimer = undefined;
        const target = reloadTargetSession;
        if (!target || target !== selectedSessionRef.current) return;
        void reloadMessages(target).catch((cause) => {
          if (reportErrors) notify(errorText(cause));
        });
      }, 60);
    }
    // A proxy can keep the stream open while no longer forwarding it, and EventSource never notices.
    // The server sends a heartbeat event every 20 seconds, so a silent minute means the stream has stalled.
    function watchStall() {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        source.close();
        setStreamConnected(false);
        connect();
      }, streamStallTimeout);
    }
    function connect() {
      source = new EventSource("/api/events", { withCredentials: true });
      source.onopen = () => {
        watchStall();
        setStreamConnected(true);
        const reconnected = hasConnected;
        hasConnected = true;
        // Skip duplicate hydration on initial connect; App/SessionWindow already loads overview, approvals and session history.
        if (!reconnected) return;
        void refresh().catch(() => {});
        void refreshApprovals();
        if (selectedSessionRef.current)
          scheduleReloadMessages(selectedSessionRef.current);
      };
      source.onerror = () => {
        setStreamConnected(false);
        void refresh().catch(() => {});
      };
      source.onmessage = receive;
      source.addEventListener("heartbeat", watchStall);
      watchStall();
    }
    function scheduleRefresh() {
      if (refreshTimer.current) return;
      refreshTimer.current = setTimeout(() => {
        refreshTimer.current = undefined;
        void refresh().catch((cause) => notify(errorText(cause)));
      }, 300);
    }
    function receive(event: MessageEvent<string>) {
      watchStall();
      let data: PoolEvent;
      try {
        data = JSON.parse(event.data) as PoolEvent;
      } catch {
        return;
      }
      const payload = data.payload;
      if (data.type === "site-settings") void loadSiteSettings().catch(() => undefined);
      const object = payload && typeof payload === "object" ? payload : {};
      if (data.type === "maintenance_changed" && object.maintenance && typeof object.maintenance === "object") {
        const maintenance = object.maintenance as MaintenanceState;
        receiveMaintenance(maintenance);
        window.dispatchEvent(new CustomEvent("clinavat:maintenance", { detail: maintenance }));
      }
      const current = data.sessionId === selectedSessionRef.current;
      if (data.type === "goal" || /^nativeGoal(?:\/|Updated$|Sampling$|$)/.test(data.type))
        window.dispatchEvent(new CustomEvent("clinavat:goal", { detail: { sessionId: data.sessionId, ...object } }));
      if (data.type === "runtime")
        window.dispatchEvent(new CustomEvent("clinavat:runtime", { detail: { sessionId: data.sessionId, runtime: payload } }));
      if (data.type === "agents")
        window.dispatchEvent(new CustomEvent("clinavat:agents", { detail: { sessionId: data.sessionId, agents: payload } }));
      if (data.type === "btw")
        window.dispatchEvent(new CustomEvent("clinavat:btw", { detail: { sessionId: data.sessionId, ...object } }));
      if (data.type === "project-jobs")
        window.dispatchEvent(new CustomEvent("clinavat:project-jobs", { detail: object }));
      if (data.type === "user-input" || (data.type === "done" && current))
        window.dispatchEvent(new Event("clinavat:user-input"));
      if (
        data.type === "turn" &&
        current &&
        typeof object.id === "string" &&
        Array.isArray(object.items) &&
        object.session_id === data.sessionId
      ) {
        receiveTurn(object as unknown as Turn);
        setStreaming("");
        setTools([]);
      }
      if (data.type === "delta" && current) {
        const value =
          typeof payload === "string"
            ? payload
            : (object.text ?? object.delta ?? object.content);
        if (typeof value === "string")
          setStreaming((previous) => previous + value);
      }
      if (data.type === "tool" && current) {
        setTools((previous) => {
          const id = String(object.id || `tool-${Date.now()}`);
          const existing = previous.find((item) => item.id === id);
          const update =
            typeof object.output === "string" ? object.output : undefined;
          const output =
            object.append === true && update !== undefined
              ? (existing?.output || "") + update
              : (update ?? existing?.output);
          const tool: ToolEvent = {
            id,
            name: String(
              object.name || object.tool || existing?.name || "工具调用",
            ),
            input: object.input ?? existing?.input,
            output:
              output && output.length > 128 * 1024
                ? "[此前输出已截断]\n" + output.slice(-128 * 1024)
                : output,
            status:
              typeof object.status === "string"
                ? object.status
                : existing?.status,
          };
          return existing
            ? previous.map((item) => (item.id === id ? tool : item))
            : [...previous, tool];
        });
      }
      if (data.type === "message" && current) {
        setStreaming("");
        if (object.role === "user") setTools([]);
        scheduleReloadMessages(selectedSessionRef.current, true);
      }
      if (data.type === "slot-usage" && object.usage)
        receiveSlotUsage(object.usage as SlotUsage);
      if (data.type === "approval") void refreshApprovals();
      if (
        data.type === "host" ||
        data.type === "slot" ||
        data.type === "session" ||
        data.type === "user-input" ||
        data.type === "question-defaults" ||
        data.type === "agent-defaults" ||
        data.type === "agent-profiles" ||
        data.type === "system-prompts" ||
        data.type === "project" ||
        data.type === "done" ||
        data.type === "error"
      )
        scheduleRefresh();
      if (data.type === "project" || data.type === "done")
        setInspectorRefresh((value) => value + 1);
      if (data.type === "done" && current) {
        setStreaming("");
        scheduleReloadMessages(selectedSessionRef.current, true);
        void refreshApprovals();
      }
      if (data.type === "notice")
        notify(String(object.message || ""), object.kind === "success" ? "success" : "warning");
      if (data.type === "error" && (!data.sessionId || current)) {
        setStreaming("");
        notify(
          typeof payload === "string"
            ? payload
            : String(object.message || object.error || "任务执行失败"),
        );
        if (current)
          scheduleReloadMessages(selectedSessionRef.current);
      }
    }
    connect();
    return () => {
      clearTimeout(stallTimer);
      clearTimeout(reloadTimer);
      source.close();
      setStreamConnected(false);
      if (refreshTimer.current) {
        clearTimeout(refreshTimer.current);
        refreshTimer.current = undefined;
      }
    };
  }, [userId, refresh, refreshApprovals, reloadMessages, receiveTurn, receiveMaintenance, notify]);
}
