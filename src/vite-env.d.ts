/// <reference types="vite/client" />

declare module "*?worker&inline" {
  const workerConstructor: {
    new (): Worker;
  };
  export default workerConstructor;
}

declare module "*?worker" {
  const workerConstructor: {
    new (): Worker;
  };
  export default workerConstructor;
}

interface Window {
  chrome?: { webview?: import("./services/desktop").DesktopHost };
  /** Benchmark hook; installed only when localStorage["pm2-native-bench"] === "1". */
  __nativeUpload?: (paths: string[]) => Promise<void>;
}
