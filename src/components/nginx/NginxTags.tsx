import { Show } from "solid-js";
import { Dynamic } from "@solidjs/web";
import Bot from "@lucide/solid/icons/bot";
import Globe from "@lucide/solid/icons/globe";
import Monitor from "@lucide/solid/icons/monitor";
import Terminal from "@lucide/solid/icons/terminal";
import { statusText } from "../../nginx/describe";
import { agentKindLabel, type AgentKind } from "../../nginx/userAgent";
import { MethodBadge, Tag, type TagTone } from "../ui/Tag";

const FAMILY_TONES: TagTone[] = ["slate", "slate", "emerald", "sky", "amber", "rose"];

/** A status code, with what it means when there is room for it. */
export function StatusTag(props: { status: number; withText?: boolean }) {
  return (
    <>
      <Tag
        tone={FAMILY_TONES[Math.floor(props.status / 100)] ?? "slate"}
        class="font-mono-data"
        title={statusText(props.status)}
      >
        {props.status}
      </Tag>
      <Show when={props.withText}>
        <span class="truncate">{statusText(props.status)}</span>
      </Show>
    </>
  );
}

export function EndpointLabel(props: { method: string; path: string }) {
  return (
    <span class="flex min-w-0 items-center gap-2">
      <MethodBadge method={props.method} />
      <span
        title={props.path}
        class="truncate font-mono-data text-[12px] text-slate-800 dark:text-slate-200"
      >
        {props.path}
      </span>
    </span>
  );
}

const KIND_ICON = {
  browser: Monitor,
  bot: Bot,
  tool: Terminal,
  unknown: Globe,
} satisfies Record<AgentKind, typeof Monitor>;

const KIND_TONE = {
  browser: "sky",
  bot: "amber",
  tool: "emerald",
  unknown: "slate",
} satisfies Record<AgentKind, TagTone>;

export function KindTag(props: { kind: AgentKind }) {
  return (
    <Tag tone={KIND_TONE[props.kind]}>
      <Dynamic component={KIND_ICON[props.kind]} class="size-3" aria-hidden="true" />
      {agentKindLabel[props.kind]}
    </Tag>
  );
}
