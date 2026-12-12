/** Whether the page runs in the desktop window (WebView2) instead of a browser. */
export function isDesktop(): boolean {
  return window.chrome?.webview !== undefined;
}
