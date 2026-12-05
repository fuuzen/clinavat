import { useSyncExternalStore } from "react";

export interface ClientZoomConfig {
  min: number;
  max: number;
  step: number;
  inUrl: string;
  outUrl: string;
  resetUrl: string;
  setUrl: string;
}

/** Injected by the Clinavat desktop and mobile client into every page it shows. */
export interface ClientShell {
  platform: string;
  version: string;
  /** Navigating here returns the client to its Hub list; omitted in detached child windows. */
  switchHubUrl?: string;
  /** True on desktop clients that support native multi-window previews, settings, and memory windows. */
  multiWindow?: boolean;
  /** Navigating here closes the current detached child window; intercepted before any network request. */
  closeWindowUrl?: string;
  /** Navigating here unminimizes and focuses the main workbench window; intercepted before any network request. */
  focusMainUrl?: string;
  /** Desktop client global zoom controls, intercepted via `on_new_window` without triggering navigation. */
  zoom?: ClientZoomConfig;
  deviceId?: string;
  publicKey?: string;
  deviceName?: string;
  arch?: string;
  osVersion?: string;
  defaultShell?: string;
  homedir?: string;
}

export interface ClientDeviceShell extends ClientShell {
  deviceId: string;
  publicKey: string;
}

export function hasClientDeviceIdentity(shell: ClientShell | null): shell is ClientDeviceShell {
  return Boolean(
    shell &&
    typeof shell.deviceId === "string" &&
    shell.deviceId.trim() &&
    typeof shell.publicKey === "string" &&
    shell.publicKey.trim(),
  );
}

export function hasMultiWindowSupport(shell: ClientShell | null): boolean {
  return Boolean(shell && shell.multiWindow === true);
}

export function hasClientZoomSupport(
  shell: ClientShell | null,
): shell is ClientShell & { zoom: ClientZoomConfig } {
  return Boolean(
    shell?.zoom &&
    typeof shell.zoom.inUrl === "string" &&
    typeof shell.zoom.outUrl === "string" &&
    typeof shell.zoom.resetUrl === "string" &&
    typeof shell.zoom.setUrl === "string",
  );
}

declare global {
  interface Window {
    __CLINAVAT_CLIENT__?: unknown;
    __CLINAVAT_ZOOM__?: unknown;
  }
}

export function readClientShell(): ClientShell | null {
  if (typeof window === "undefined") return null;
  const shell = window.__CLINAVAT_CLIENT__ as Partial<ClientShell> | undefined;
  if (!shell || typeof shell.platform !== "string" || typeof shell.version !== "string") {
    return null;
  }
  if (typeof shell.switchHubUrl !== "string" && shell.multiWindow !== true) {
    return null;
  }
  return shell as ClientShell;
}

function subscribe(listener: () => void) {
  // Android may inject the client marker after the page scripts have started.
  window.addEventListener("clinavat:client", listener);
  return () => window.removeEventListener("clinavat:client", listener);
}

export function useClientShell() {
  return useSyncExternalStore(subscribe, readClientShell, () => null);
}

function readClientZoom(): number {
  if (typeof window === "undefined") return 1;
  const raw = window.__CLINAVAT_ZOOM__;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 1;
}

function subscribeZoom(listener: () => void) {
  window.addEventListener("clinavat:zoom", listener);
  window.addEventListener("clinavat:client", listener);
  return () => {
    window.removeEventListener("clinavat:zoom", listener);
    window.removeEventListener("clinavat:client", listener);
  };
}

export function useClientZoom() {
  const shell = useClientShell();
  const level = useSyncExternalStore(subscribeZoom, readClientZoom, () => 1);
  const config = hasClientZoomSupport(shell) ? shell.zoom : null;

  const trigger = (url: string) => {
    if (typeof window === "undefined" || typeof window.open !== "function") return;
    window.open(url, "_blank", "noopener");
  };

  return {
    supported: Boolean(config),
    platform: shell?.platform ?? "",
    level,
    min: config?.min ?? 0.5,
    max: config?.max ?? 2.0,
    step: config?.step ?? 0.1,
    zoomIn: () => {
      if (config) trigger(config.inUrl);
    },
    zoomOut: () => {
      if (config) trigger(config.outUrl);
    },
    zoomReset: () => {
      if (config) trigger(config.resetUrl);
    },
    setZoom: (next: number) => {
      if (!config || !Number.isFinite(next)) return;
      const clamped = Math.min(config.max, Math.max(config.min, Math.round(next * 100) / 100));
      trigger(`${config.setUrl}?level=${clamped.toFixed(2)}`);
    },
  };
}
