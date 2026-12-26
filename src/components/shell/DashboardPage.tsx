import { createEffect, Loading, Show } from "solid-js";
import { render } from "@solidjs/web";
import { LOG_KINDS, type LogKind } from "../../logs/kind";
import { warmUp } from "../../session/reports";
import { appStore } from "../../store/appStore";
import { LOG_STATES, LOG_STORES } from "../../store/stores";
import { whenIdle } from "../../utils/idle";
import { DASHBOARDS } from "./dashboards";
import { PageHeader } from "./PageHeader";
import { Welcome } from "./Welcome";

/** A dashboard, or the start page until it has logs. */
export function DashboardPage(props: { kind: LogKind }) {
  return (
    <Show when={LOG_STATES[props.kind].hasData} fallback={<Welcome kind={props.kind} />}>
      <Loading>
        <Page kind={props.kind} />
      </Loading>
    </Show>
  );
}

function Page(props: { kind: LogKind }) {
  const { Content, nav } = DASHBOARDS[props.kind];
  createEffect(nav.active, (_, previous) => {
    // Another view starts at its top.
    if (previous !== undefined) document.getElementById("main")?.scrollTo(0, 0);
  });
  return (
    <div class="rise-children mx-auto flex w-full max-w-[1600px] flex-col gap-3 px-3 pb-8 lg:px-6">
      <PageHeader kind={props.kind} />
      <Content />
    </div>
  );
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

/** Whether a log is loaded or on its way. */
const isInUse = () =>
  appStore.getState().importPercent !== null ||
  LOG_KINDS.some((kind) => LOG_STORES[kind].getState().hasData);

/**
 * Builds each dashboard once while the app is idle, out of sight and with the report of a made-up
 * log. Browsers compile code, load fonts and measure text on first use, which takes most of the
 * time from a finished parse to the page, so the first real report then shows up much sooner.
 */
export function warmUpDashboards(): void {
  for (const kind of LOG_KINDS) whenIdle(() => void warmUpDashboard(kind));
  // The dashboards' number font: loading it on first use would lay the page out twice.
  whenIdle(() => {
    for (const weight of [400, 500, 600]) void document.fonts.load(`${weight} 1em "IBM Plex Mono"`);
  });
}

async function warmUpDashboard<Kind extends LogKind>(kind: Kind): Promise<void> {
  // Its code is fetched at idle, well before a parse can finish.
  const content = DASHBOARDS[kind].Content.preload();
  const sample = await warmUp(kind);
  await content;
  whenIdle(() => void rehearse(kind, sample));
}

async function rehearse(kind: LogKind, sample: object): Promise<void> {
  if (isInUse()) return;
  const store = LOG_STORES[kind];
  // SAFETY: the sample is a report of this kind. Without `hasData` the app shows none of it.
  const setResult = (result: object | null) => store.setState({ result } as object);
  setResult(sample);
  const host = document.createElement("div");
  host.className = "invisible fixed inset-0 overflow-hidden contain-strict";
  host.inert = true;
  document.body.append(host);
  const dispose = render(() => <Page kind={kind} />, host);
  // The first frame gives the charts their size, which draws them.
  await nextFrame();
  await nextFrame();
  dispose();
  host.remove();
  if (store.getState().result === sample) setResult(null);
}
