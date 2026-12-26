import type { Component } from "solid-js";
import type { LogKind } from "../../logs/kind";

/** An entry of the sidebar below the name of a dashboard. */
type NavItem = {
  key: string;
  label: string;
  /** How many rows there are; undefined shows no number. */
  count?: () => number | undefined;
  isVisible?: () => boolean;
  onSelect: () => void;
};

/** What the page around the dashboards has to know of one. */
export type Dashboard = {
  kind: LogKind;
  title: () => string;
  nav: { items: NavItem[]; active: () => string };
  /** What is loaded, such as "1.2K requests". */
  summary: () => string;
  /** Its content, which is loaded once the page is idle. */
  Content: Component & { preload: () => Promise<unknown> };
  exportReport: () => Promise<void>;
};

/** Names and counts of a dashboard's views. */
type ViewInfo<View extends string> = Record<
  View,
  { label: string; count: () => number | undefined }
>;

/** The sidebar entries of a dashboard that shows one view at a time. */
export function viewNav<View extends string>(
  views: readonly View[],
  info: ViewInfo<View>,
  active: () => View,
  setView: (view: View) => void,
): Dashboard["nav"] {
  return {
    active,
    items: views.map((view) => ({
      key: view,
      ...info[view],
      onSelect: () => setView(view),
    })),
  };
}
