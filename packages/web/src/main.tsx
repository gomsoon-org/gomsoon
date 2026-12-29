import { hasAndroidPlugin } from "./lib/phone-platform";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import {
  disconnectRemoteHost,
  getActiveRemoteHost,
  reconnectRemoteHost,
} from "./api";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { listenForAndroidBack } from "./lib/android-back";

if (hasAndroidPlugin("App")) listenForAndroidBack();

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <AppErrorBoundary
        isRemote={() => getActiveRemoteHost() !== null}
        reconnect={reconnectRemoteHost}
        disconnect={disconnectRemoteHost}
      >
        <App />
      </AppErrorBoundary>
    </StrictMode>,
  );
}
