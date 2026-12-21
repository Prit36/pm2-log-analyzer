import { Show } from "solid-js";
import { Dynamic, type JSX } from "@solidjs/web";
import Bot from "@lucide/solid/icons/bot";
import Globe from "@lucide/solid/icons/globe";
import Monitor from "@lucide/solid/icons/monitor";
import Terminal from "@lucide/solid/icons/terminal";
import { statusText } from "../../nginx/describe";
import { agentKindLabel, type AgentKind } from "../../nginx/userAgent";
import { cn } from "../../utils/cn";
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

export function KindIcon(props: { kind: AgentKind }) {
  return (
    <Tag tone={KIND_TONE[props.kind]} title={agentKindLabel[props.kind]} class="p-1">
      <Dynamic component={KIND_ICON[props.kind]} class="size-3.5" aria-hidden="true" />
      <span class="sr-only">{agentKindLabel[props.kind]}</span>
    </Tag>
  );
}

/** A row's name over what it stands for, as tall as the count and bar beside it. */
export function SourceName(props: {
  name: string;
  detail?: string;
  icon?: JSX.Element;
  mono?: boolean;
}) {
  return (
    <span
      class="flex items-center gap-2.5"
      title={[props.name, props.detail].filter(Boolean).join("\n")}
    >
      {props.icon}
      <span class="min-w-0">
        <span
          class={cn(
            "block truncate leading-4.5 font-medium text-slate-900 dark:text-slate-100",
            props.mono && "font-mono-data text-[12px]",
          )}
        >
          {props.name}
        </span>
        <Show when={props.detail}>
          <span class="block truncate text-[11px] leading-4 text-slate-500 dark:text-slate-400">
            {props.detail}
          </span>
        </Show>
      </span>
    </span>
  );
}
