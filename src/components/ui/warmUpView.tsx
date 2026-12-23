import type { Component } from "solid-js";
import { render } from "@solidjs/web";
import { analysisStore } from "../../store/analysisStore";
import type { StoreApi } from "../../store/createStore";
import { mongoStore } from "../../store/mongoStore";
import { nginxStore } from "../../store/nginxStore";
import { whenIdle } from "../../utils/idle";

/** Whether a log is loaded or on its way. */
const isInUse = () =>
  [analysisStore, mongoStore, nginxStore].some((store) => {
    const { hasData, isParsing } = store.getState();
    return hasData || isParsing;
  });

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

/**
 * Builds a dashboard once while the app is idle, out of sight and with the report of a made-up
 * log. Browsers compile code, load fonts and measure text on first use, which takes most of the
 * time from a finished parse to the page, so the first real report then shows up much sooner.
 */
export function warmUpView<R, S extends { result: R | null; hasData: boolean }>(
  Dashboard: Component<{ result: R }> & {
    preload: () => Promise<{ default: Component<{ result: R }> }>;
  },
  store: StoreApi<S>,
  getSample: () => Promise<R>,
): void {
  whenIdle(() => {
    const view = Dashboard.preload();
    void getSample().then(async (sample) => {
      const { default: Loaded } = await view;
      whenIdle(() => void rehearse(Loaded, store, sample));
    });
  });
}

async function rehearse<R, S extends { result: R | null }>(
  Dashboard: Component<{ result: R }>,
  store: StoreApi<S>,
  sample: R,
): Promise<void> {
  if (isInUse()) return;
  // SAFETY: `result` is a key of every state here. Without `hasData` the app shows none of it.
  const setResult = (result: R | null) => store.setState({ result } as Partial<S>);
  setResult(sample);
  const host = document.createElement("div");
  host.className = "invisible fixed inset-0 overflow-hidden contain-strict";
  host.inert = true;
  document.body.append(host);
  const dispose = render(() => <Dashboard result={sample} />, host);
  // The first frame gives the charts their size, which draws them.
  await nextFrame();
  await nextFrame();
  dispose();
  host.remove();
  if (store.getState().result === sample) setResult(null);
}
