/**
 * Favor Printer main process: wires Electron to the shell modules. Decisions
 * live in `shell/` and `services/`, where tests reach them; this file only
 * constructs things and connects them.
 */

import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  powerMonitor,
  powerSaveBlocker,
  safeStorage,
  shell,
  Tray,
  utilityProcess,
} from "electron";
import { autoUpdater } from "electron-updater";

import { PRODUCT_NAME, printerSetupFailureCopy, type StatusColor } from "../shared";
import {
  appSupportDir,
  chooseSupportDir,
  windowsStateDir,
  createCommandRunner,
  createLegacyRelay,
  createPowerController,
  createPrinterService,
  createPrinterSetup,
  createWindowsPrinterService,
  createWindowsPrinterSetup,
  windowsResourcePaths,
  noLegacyMacAgent,
  createSecretStore,
  createUpdateController,
  enroll,
  renameInCloud,
  readCloudNames,
  systemTimers,
} from "./services";
import { createAppController } from "./shell/controller";
import { apiFromController, handlersFor, isTrustedSender, registerIpcHandlers, type IpcMainLike } from "./shell/ipc";
import { createDeferredOpen, createLoginItemApplier, detectLoginLaunch, readWindowsStartupApproval, shouldShowWindowAtLaunch } from "./shell/launch";
import { acquireSingleInstance, wireActivate } from "./shell/lifecycle";
import { createLogger, createRotatingFileSink, describeError, silentLogger } from "./shell/log";
import { createQuitCoordinator } from "./shell/quit";
import { wirePowerMonitor, type PowerMonitorLike } from "./shell/powerWiring";
import { createPrefsStore } from "./shell/prefs";
import { createUtilityRelayForker, relayEntryPath, type UtilityProcessModule } from "./shell/relayEnv";
import { parseSelfTestArg, runSelfTest } from "./shell/selfTest";
import { createRelaySupervisor } from "./shell/supervisor";
import { createTrayView } from "./shell/tray";
import { trayIconPng } from "./shell/trayIcons";
import { createUpdaterAdapter, type AutoUpdaterLike } from "./shell/updaterAdapter";
import { createSetupWindowManager, type WindowLike, type WindowOptions } from "./shell/windows";

const printerModeName = (cutLabels: boolean) => (cutLabels ? "cutter mode" : "tear-off mode");
const PRINTER_SETTINGS_URL = process.platform === "win32" ? "ms-settings:printers" : "x-apple.systempreferences:com.apple.Print-Scan-Settings.extension";

const osVersion = () => `${process.platform === "win32" ? "Windows" : "macOS"} ${process.getSystemVersion()}`;

const relayForker = () =>
  createUtilityRelayForker({
    utilityProcess: utilityProcess as unknown as UtilityProcessModule,
    entry: relayEntryPath(__dirname),
    processEnv: process.env,
  });

async function runSelfTestMode(apiUrl: string): Promise<void> {
  // A temporary userData keeps this run away from real preferences and secrets.
  const workDir = mkdtempSync(path.join(os.tmpdir(), "favor-printer-self-test-"));
  app.setPath("userData", workDir);
  app.dock?.hide();
  await app.whenReady();
  let exitCode = 1;
  try {
    const result = await runSelfTest({
      apiUrl,
      fork: relayForker(),
      workDir,
      appVersion: app.getVersion(),
      osVersion: osVersion(),
      timers: systemTimers,
      log: silentLogger,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    exitCode = result.ok ? 0 : 1;
  } catch {
    process.stdout.write(`${JSON.stringify({ type: "self-test", ok: false, error: "unexpected" })}\n`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  app.exit(exitCode);
}

async function runApp(): Promise<void> {
  // Electron's own folder (logs, caches, and the key that decrypts the token). On Windows it stays in %APPDATA%.
  const userDataDir = appSupportDir(os.homedir(), process.platform, process.env.APPDATA);
  app.setPath("userData", userDataDir);

  const setupWindowRef: { current: ReturnType<typeof createSetupWindowManager> | null } = { current: null };
  const showSetup = () => {
    // Without a Dock icon the window would open behind other apps.
    setupWindowRef.current?.show();
  };
  const deferredOpen = createDeferredOpen();

  if (!acquireSingleInstance(app, () => deferredOpen.request())) {
    app.quit();
    return;
  }
  app.dock?.hide();
  const dockHiddenAt = app.dock ? Date.now() : undefined;

  const log = createLogger(
    createRotatingFileSink(path.join(app.getPath("logs"), "main.log"), {
      append: (file, text) => appendFileSync(file, text),
      size: (file) => {
        try {
          return statSync(file).size;
        } catch {
          return 0;
        }
      },
      rename: renameSync,
      mkdir: (dir) => void mkdirSync(dir, { recursive: true }),
    }),
  );
  // Windows keeps the token, preferences and spool per PC, in %LOCALAPPDATA%. Earlier builds kept them in userData, so move
  // them before anything reads them. If the move fails, this launch runs on the old folder, so it never starts from an
  // empty state while the real one sits next to it.
  const supportDir =
    process.platform === "win32"
      ? chooseSupportDir({
          userDataDir,
          from: userDataDir,
          to: windowsStateDir(os.homedir(), process.env.LOCALAPPDATA),
          log: (message) => log("info", "migrate", message),
        })
      : userDataDir;
  process.on("uncaughtException", (error) => log("error", "main", `uncaught: ${describeError(error)}`));
  process.on("unhandledRejection", (reason) => log("error", "main", `unhandled rejection: ${describeError(reason)}`));

  // Closing the setup window must not quit a menu-bar app.
  app.on("window-all-closed", () => undefined);

  await app.whenReady();
  // Windows would draw Electron's default File/Edit/View/Window bar inside the setup window. macOS keeps it in the
  // system menu bar, where its Edit roles provide Cmd+C/V for the pairing code.
  if (process.platform === "win32") Menu.setApplicationMenu(null);

  const prefs = createPrefsStore({ file: path.join(supportDir, "prefs.json") });
  await prefs.load();

  const rendererDir = path.join(__dirname, "renderer");
  const pagePath = path.join(rendererDir, "index.html");
  const windows = createSetupWindowManager({
    create: (options: WindowOptions) => new BrowserWindow(options as unknown as Electron.BrowserWindowConstructorOptions) as unknown as WindowLike,
    preloadPath: path.join(__dirname, "preload.js"),
    pagePath,
    activate: () => app.focus({ steal: true }),
    dock: app.dock,
    dockHiddenAt,
    // Closing the window (button or Cmd+W) abandons a re-pair: the old pairing carries on and the tray returns to normal.
    onClosed: () => void controller.cancelReenroll(),
  });
  setupWindowRef.current = windows;

  const updateAdapter = createUpdaterAdapter(autoUpdater as unknown as AutoUpdaterLike, log);
  const updates = createUpdateController({
    adapter: updateAdapter,
    channel: prefs.get().channel,
    onState: (state) => controller.setUpdateState(state),
    onChecked: (checkedAt) => controller.setUpdateCheckedAt(checkedAt),
  });

  const run = createCommandRunner();
  const applyLoginItem = createLoginItemApplier({
    app,
    platform: process.platform,
    readApproval: () => readWindowsStartupApproval(run),
    onError: (error) => log("warn", "main", `login item: ${describeError(error)}`),
  });
  const isWindows = process.platform === "win32";
  const windowsPaths = windowsResourcePaths({
    packaged: app.isPackaged,
    resourcesDir: process.resourcesPath,
    projectDir: path.resolve(__dirname, ".."),
  });
  const controller = createAppController({
    version: app.getVersion(),
    osVersion: osVersion(),
    platform: process.platform,
    windowsScriptPath: isWindows ? windowsPaths.printPath : undefined,
    appSupportDir: supportDir,
    prefs,
    secrets: createSecretStore({ file: path.join(supportDir, "relay-token.bin"), safeStorage }),
    printers: isWindows
      ? createWindowsPrinterService({ run, powershellPath: windowsPaths.powershellPath, probePath: windowsPaths.probePath })
      : createPrinterService({ run }),
    printerSetup: isWindows
      ? createWindowsPrinterSetup({ run, powershellPath: windowsPaths.powershellPath, printPath: windowsPaths.printPath })
      : createPrinterSetup({ run }),
    legacy: isWindows ? noLegacyMacAgent() : createLegacyRelay({
      run,
      homeDir: os.homedir(),
      uid: process.getuid?.() ?? 0,
      fileExists: async (file) => {
        try {
          statSync(file);
          return true;
        } catch {
          return false;
        }
      },
    }),
    enroll,
    rename: renameInCloud,
    readCloudNames,
    createSupervisor: (hooks) => createRelaySupervisor({ fork: relayForker(), log, ...hooks }),
    power: createPowerController({ blocker: powerSaveBlocker }),
    updates,
    ui: {
      showSetupWindow: showSetup,
      closeSetupWindow: () => windows.close(),
      askLabelCameOut: async () => {
        const { response } = await dialog.showMessageBox({
          type: "question",
          message: "Did a label come out?",
          detail: "Favor Printer sent the label to the printer. That does not prove a label printed, so check the printer.",
          buttons: ["Yes, a label came out", "No label came out"],
          defaultId: 0,
          cancelId: 1,
        });
        return response === 0;
      },
      confirmPrinterSetup: async () => {
        // Buttons: No, tear off (the default); Yes, cut; Cancel.
        const { response } = await dialog.showMessageBox({
          type: "question",
          message: "Cut labels automatically?",
          detail: "No sets tear-off mode. Yes sets cutter mode. The printer feeds a few blank labels while it calibrates.",
          buttons: ["No, tear off", "Yes, cut", "Cancel"],
          defaultId: 0,
          cancelId: 2,
        });
        if (response === 2) return null;
        return response === 1;
      },
      showPrinterSetupResult: (result, cutLabels) => {
        void dialog.showMessageBox({
          type: result.ok ? "info" : "warning",
          message: result.ok ? "Printer set up" : "Printer setup did not finish",
          detail: result.ok ? `The printer is in ${printerModeName(cutLabels)}. It is calibrated and the settings are saved.` : printerSetupFailureCopy(result),
        });
      },
      openPrinterSettings: () => shell.openExternal(PRINTER_SETTINGS_URL),
    },
    applyOpenAtLogin: (enabled, options) => void applyLoginItem(enabled, options),
    log,
  });
  wireActivate(app, () => controller.showSetup());

  // Quit: stop the relay (waiting for a send that is writing, and staying open while one still is),
  // then let an update install if the policy allows it, then exit.
  const quit = createQuitCoordinator({
    shutdown: () => controller.shutdown(),
    settled: () => controller.settled(),
    pendingEntries: () => controller.pendingEntries(),
    reconciliationState: () => controller.reconciliationState(),
    updates,
    quit: () => app.quit(),
    log: (message) => log("info", "main", message),
  });
  const requestQuit = () =>
    quit.request().catch((error) => log("error", "main", `quit failed: ${describeError(error)}`));
  app.on("before-quit", (event) => {
    if (quit.isQuitAllowed()) return;
    event.preventDefault();
    void requestQuit();
  });

  const icons = Object.fromEntries(
    (["green", "amber", "red"] as const).map((color: StatusColor) => {
      const image = nativeImage.createFromBuffer(trayIconPng(color, 1), { scaleFactor: 1 });
      image.addRepresentation({ scaleFactor: 2, buffer: trayIconPng(color, 2) });
      image.setTemplateImage(true);
      return [color, image];
    }),
  ) as Record<StatusColor, Electron.NativeImage>;

  const tray = new Tray(icons.amber);
  const trayView = createTrayView({
    tray,
    icons,
    buildMenu: (template) => Menu.buildFromTemplate(template as Electron.MenuItemConstructorOptions[]),
    actions: {
      pause: () => void controller.setPaused(true),
      resume: () => void controller.setPaused(false),
      testPrint: () => void controller.testPrintFromMenu(),
      setupPrinter: () => void controller.setupPrinterFromMenu(),
      openSetup: () => controller.openSetup(),
      reenroll: () => controller.beginReenroll(),
      // The window asks for confirmation before anything is turned off.
      migrateLegacy: () => controller.openSetup(),
      setOpenAtLogin: (enabled) => void controller.setOpenAtLogin(enabled),
      checkForUpdates: () => void updates.checkNow(),
      setChannel: (channel) => void controller.setChannel(channel),
      quit: () => void requestQuit(),
    },
  });
  controller.subscribe((snapshot) => {
    trayView.render(snapshot);
    windows.send(snapshot);
  });

  registerIpcHandlers({
    ipcMain: ipcMain as unknown as IpcMainLike,
    handlers: handlersFor(apiFromController(controller, async () => void requestQuit())),
    isTrusted: (event) =>
      isTrustedSender(event, { webContentsId: windows.webContentsId, pageUrl: pathToFileURL(pagePath).href }),
    onRejected: (channel, reason) => log("warn", "ipc", `rejected ${channel}: ${reason}`),
  });

  wirePowerMonitor(powerMonitor as unknown as PowerMonitorLike, controller);

  await controller.initialize();
  updates.start();
  const first = controller.snapshot();
  // A second launch during startup wins over the quiet login path.
  const honoredEarlyRequest = deferredOpen.ready(() => controller.openSetup());
  if (
    !honoredEarlyRequest &&
    shouldShowWindowAtLaunch({
      wasOpenedAtLogin: detectLoginLaunch(app, process.platform, process.argv),
      setupStep: first.setupStep,
      legacyRelayLoaded: first.legacyRelayLoaded,
      revoked: first.status.color === "red",
    })
  ) {
    showSetup();
  }
  log("info", "main", `${PRODUCT_NAME} ${app.getVersion()} started`);
}

const selfTest = parseSelfTestArg(process.argv);
if (selfTest.kind === "invalid") {
  process.stdout.write(`${JSON.stringify({ type: "self-test", ok: false, error: "invalid_argument", reason: selfTest.reason })}\n`);
  app.exit(2);
} else if (selfTest.kind === "run") {
  void runSelfTestMode(selfTest.apiUrl);
} else {
  void runApp().catch((error) => {
    console.error(describeError(error));
    app.exit(1);
  });
}
