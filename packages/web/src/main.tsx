import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { isNativeMobileRuntime } from "./api";
import { listenForAndroidBack } from "./lib/android-back";

if (isNativeMobileRuntime()) listenForAndroidBack();

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
