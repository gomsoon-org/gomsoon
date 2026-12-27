/**
 * Coordinates app quit on macOS so cleanup finishes cleanly before exit and
 * avoids Electron's macOS window-all-closed handler vetoing a second app.quit().
 */
export interface QuitLifecycleApp {
  quit(): void;
  exit(exitCode?: number): void;
  relaunch?(): void;
}

export interface QuitLifecycleOptions {
  app: QuitLifecycleApp;
  getKeepRunningAfterQuit(): boolean;
  cleanup(options: { stopDaemon: boolean }): Promise<void>;
}

export interface QuitLifecycle {
  handleBeforeQuit(event: { preventDefault(): void }): void;
  quitAndStopDaemon(): void;
  restart(): void;
  prepareForUpdateInstall(): Promise<void>;
}

export function createQuitLifecycle(options: QuitLifecycleOptions): QuitLifecycle {
  const { app, getKeepRunningAfterQuit, cleanup } = options;
  let quitting = false;
  let quittingForUpdate = false;
  let forceStopDaemon = false;

  return {
    handleBeforeQuit(event) {
      if (quittingForUpdate) return;
      event.preventDefault();
      if (quitting) return;
      quitting = true;
      const stopDaemon = forceStopDaemon || !getKeepRunningAfterQuit();
      void cleanup({ stopDaemon })
        .catch(() => undefined)
        .finally(() => app.exit(0));
    },

    quitAndStopDaemon() {
      forceStopDaemon = true;
      app.quit();
    },

    restart() {
      if (quitting) return;
      quitting = true;
      void cleanup({ stopDaemon: true })
        .catch(() => undefined)
        .finally(() => {
          app.relaunch?.();
          app.exit(0);
        });
    },

    async prepareForUpdateInstall() {
      quittingForUpdate = true;
      quitting = true;
      await cleanup({ stopDaemon: true });
    },
  };
}
