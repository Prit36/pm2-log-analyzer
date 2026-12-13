import { For } from "solid-js";
import { collectionLabel, ISSUE_LABELS } from "../../mongo/describe";
import type { MongoIssue } from "../../mongo/types";
import { Tag, type TagTone } from "../ui/Tag";

const OP_TONES = new Map<string, TagTone>([
  ["find", "sky"],
  ["aggregate", "violet"],
  ["distinct", "indigo"],
  ["getMore", "teal"],
  ["update", "amber"],
  ["findAndModify", "amber"],
  ["delete", "rose"],
]);

export function OpTag(props: { op: string }) {
  return (
    <Tag tone={OP_TONES.get(props.op) ?? "slate"} class="font-mono-data">
      {props.op}
    </Tag>
  );
}

const ISSUE_TONES = {
  collscan: "amber",
  regex: "slate",
  scan: "amber",
  planning: "amber",
  sort: "slate",
  disk: "slate",
  replanned: "slate",
  failed: "rose",
} satisfies Record<MongoIssue, TagTone>;

export function IssueTags(props: { issues: readonly MongoIssue[] }) {
  return (
    <For each={props.issues}>
      {(issue) => <Tag tone={ISSUE_TONES[issue]}>{ISSUE_LABELS[issue]}</Tag>}
    </For>
  );
}

/** An operation on a collection with as many of its problems as fit on one line. */
export function QueryLine(props: { op: string; ns: string; issues: readonly MongoIssue[] }) {
  return (
    <span class="flex items-center gap-2">
      <OpTag op={props.op} />
      <span
        title={props.ns}
        class="max-w-[65%] shrink-0 truncate font-medium text-slate-900 dark:text-slate-100"
      >
        {collectionLabel(props.ns)}
      </span>
      {/* Tags that do not fit wrap to a second line, which is cut off. */}
      <span
        title={props.issues.map((issue) => ISSUE_LABELS[issue]).join(", ")}
        class="flex h-[18px] min-w-0 flex-1 flex-wrap gap-x-1.5 gap-y-2 overflow-hidden"
      >
        <IssueTags issues={props.issues} />
      </span>
    </span>
  );
}
