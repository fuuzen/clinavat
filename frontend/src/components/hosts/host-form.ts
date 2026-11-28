import type { SshEndpoint } from "./EndpointFields";

export interface JumpHopDraft extends SshEndpoint {
  uid: string;
  sourceIndex?: number;
}

export function hostPayload(
  form: HTMLFormElement,
  target: SshEndpoint,
  jumps: JumpHopDraft[],
) {
  const data = new FormData(form);
  const privateKey = String(data.get("privateKey") || "").trim();
  const jumpHosts = jumps.map((hop) => {
    const hopKey = String(data.get(`jumpPrivateKey-${hop.uid}`) || "").trim();
    return {
      host: hop.host.trim(),
      port: hop.port,
      username: hop.username.trim(),
      ...(hopKey ? { privateKey: hopKey } : {}),
      ...(hop.sourceIndex !== undefined ? { sourceIndex: hop.sourceIndex } : {}),
    };
  });
  return {
    name: String(data.get("name") || "").trim(),
    ...target,
    host: target.host.trim(),
    username: target.username.trim(),
    ...(privateKey ? { privateKey } : {}),
    jumpHosts,
  };
}
