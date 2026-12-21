import { nginxState, type NginxView } from "../../store/nginxStore";

/** Names and counts of the Nginx views, for the sidebar, the phone tabs and the page title. */
export const NGINX_VIEW_INFO = {
  endpoints: { label: "Endpoints", count: () => nginxState.result?.endpointCount },
  errors: { label: "Errors", count: () => nginxState.result?.summary.errorCount || undefined },
  traffic: { label: "Traffic", count: () => undefined },
  clients: { label: "Clients", count: () => nginxState.result?.clientCount },
  referrers: { label: "Referrers", count: () => nginxState.result?.referrerCount },
  userAgents: { label: "User agents", count: () => nginxState.result?.userAgentCount },
} satisfies Record<NginxView, { label: string; count: () => number | undefined }>;
