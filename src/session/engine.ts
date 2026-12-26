import { BrowserEngine } from "../engine/browser/engine";
import { DesktopEngine } from "../engine/desktop/engine";
import type { LogEngine } from "../engine/engine";
import { isDesktop } from "../utils/platform";

/** Has the loaded logs. What the app shows of them is in `src/store`. */
export const engine: LogEngine = isDesktop() ? new DesktopEngine() : new BrowserEngine();
