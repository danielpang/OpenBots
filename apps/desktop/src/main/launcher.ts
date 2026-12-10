import type {
  ConnectionInfo,
  ConnectOptions,
  ProfileKind,
  ServerCheckResult,
  ServerProfile,
} from '../ipc.js';
import { stackView } from '../renderer/stack-view.js';
import { parseServerAddress, ServerUrlError } from '../server-url.js';
import type { StackManager } from '../stack/manager.js';
import type { CloudSignIn } from './cloud-sign-in.js';
import { CLOUD_PROFILE_ID, LOCAL_PROFILE_ID, type ProfileStore } from './profiles.js';
import type { SessionToken } from './tokens.js';
import {
  checkServer,
  entryPath,
  ServerCheckError,
  waitUntilReady,
  type FetchLike,
  type WaitOptions,
} from './server-check.js';

// Which connection the app opens, and the ways to choose one (plan 14.4): an
// OpenBots account on the hosted server, a self-hosted server, the bundled
// stack on this Mac, or another OpenBots server (often another Mac's) that
// this Mac pairs with through its relay, with the link its "Pair your
// phone…" window shows. All but This Mac are thin clients: nothing here
// touches the stack manager unless the connection is This Mac. Plain, so it
// is tested without Electron; ./index.ts gives it the main window.

export interface LauncherWindow {
  /**
   * Loads `path` of the profile's server in the main window, making it the
   * window's profile, once the server answers as OpenBots (./opener.ts).
   * Resolves false when it did not, and the window shows the start page.
   */
  openServer(profile: ServerProfile, path?: string): Promise<boolean>;
  /** The start page for the profile: its stack controls for This Mac, and the way to change. */
  showStart(profile: ServerProfile, options?: { upgrade?: boolean; logs?: boolean }): Promise<void>;
  /** The three choices. */
  showWelcome(): Promise<void>;
}

export type LauncherStack = Pick<
  StackManager,
  'status' | 'start' | 'stop' | 'refresh' | 'pendingUpgrade'
>;

export interface LauncherOptions {
  profiles: ProfileStore;
  stack: LauncherStack;
  fetch: FetchLike;
  cloudUrl: string | null;
  window: LauncherWindow;
  /**
   * Pairs with the server of a pairing link and saves it (./paired.ts);
   * resolves its profile. Missing where pairing is not wired up.
   */
  pair?: (link: string) => Promise<ServerProfile>;
  /**
   * OpenBots Cloud sign-in in the default browser (./cloud-sign-in.ts), and
   * where the session it ends with is kept (./tokens.ts). Without them the
   * account's sign-in opens in the window, as before; with them too when
   * the server does not offer it (`CloudSignIn.available`).
   */
  cloudSignIn?: CloudSignIn;
  saveToken?: (profileId: string, token: SessionToken) => Promise<void>;
  /** For tests: how long and how often to wait for /readyz. */
  wait?: WaitOptions;
}

const LABELS: Record<ProfileKind, string> = {
  local: 'This Mac',
  remote: 'Self-hosted',
  cloud: 'OpenBots account',
  paired: 'Paired',
};

/**
 * "This Mac", "Self-hosted", "Paired" or "OpenBots account", and the server's
 * host. A paired server's address is the app's own proxy, so its name stands
 * in for the host, and it reports `remote`, which every web app knows.
 */
export function describeConnection(profile: ServerProfile): Omit<ConnectionInfo, 'stack'> {
  const { kind } = profile;
  const paired = kind === 'paired';
  return {
    kind: kind === 'paired' ? 'remote' : kind,
    label: LABELS[profile.kind],
    host: paired ? profile.name : new URL(profile.url).host,
    url: profile.url,
  };
}

/** The tray menu's header line: the kind and the host. */
export function connectionHeader(profile: ServerProfile): string {
  const { label, host } = describeConnection(profile);
  return `${label} (${host})`;
}

/** Errors the owner can act on cross IPC as their sentence alone. */
function readable(error: unknown): never {
  if (error instanceof ServerUrlError || error instanceof ServerCheckError) {
    throw new Error(error.message);
  }
  throw error;
}

export interface Launcher {
  options(): Promise<ConnectOptions>;
  /**
   * Opens the chosen connection, or the three choices on first launch;
   * `start` when its server did not pass the check and the start page shows.
   */
  launch(): Promise<'welcome' | 'server' | 'start' | 'upgrade'>;
  /** Back to the three choices; saved profiles stay. */
  changeConnection(): Promise<void>;
  /**
   * OpenBots Cloud: opens the browser to sign in, where the server offers it
   * (`finishCloudSignIn` takes its answer), or else the account's sign-in in
   * the window. Says which.
   */
  connectCloud(): Promise<'browser' | 'window'>;
  /** The browser's `openbots://app-sign-in` answer: keeps the session and opens the account. */
  finishCloudSignIn(link: string): Promise<void>;
  checkServer(input: string): Promise<ServerCheckResult>;
  connectServer(input: string): Promise<void>;
  /** Pairs with another OpenBots server from its pairing link, saves it and opens it. */
  connectPaired(link: string): Promise<void>;
  /** After the start page started the stack: waits for /readyz, then opens the web app. */
  connectLocal(): Promise<void>;
  info(): Promise<ConnectionInfo>;
  /** This Mac only: the web app's Start, Stop and Show logs. */
  startLocal(): Promise<ConnectionInfo>;
  stopLocal(): Promise<void>;
  showLocalLogs(): Promise<void>;
}

export function createLauncher(options: LauncherOptions): Launcher {
  const { profiles, stack, fetch, cloudUrl, window } = options;

  async function check(input: string): Promise<ServerCheckResult> {
    try {
      const address = parseServerAddress(input);
      const result = await checkServer(fetch, address.url);
      return { ...result, warning: address.warning };
    } catch (error) {
      return readable(error);
    }
  }

  async function activeLocal(): Promise<ServerProfile> {
    const profile = await profiles.active();
    if (profile.kind !== 'local') {
      throw new Error('Only a connection to This Mac runs the OpenBots server here.');
    }
    return profile;
  }

  async function info(): Promise<ConnectionInfo> {
    const profile = await profiles.active();
    const base = describeConnection(profile);
    if (profile.kind !== 'local') return base;
    const view = stackView(await stack.status());
    const state = view.running ? 'running' : view.canStop ? 'unhealthy' : 'stopped';
    return { ...base, stack: { state, text: view.text } };
  }

  return {
    async options() {
      return { cloudUrl, chosen: (await profiles.list()).chosen };
    },

    async launch() {
      const view = await profiles.list();
      if (!view.chosen) {
        // Only an install from before the choice existed has no file and a stack .env.
        await profiles.recordNoChoice().catch(() => undefined);
        await window.showWelcome();
        return 'welcome';
      }
      const profile = view.profiles.find((p) => p.id === view.activeId)!;
      // A stack left running by an older app gets this one's settings first.
      if (profile.kind === 'local') await stack.refresh().catch(() => false);
      // The start page already shows why; a stopped stack's start there moves it to the release.
      if (!(await window.openServer(profile))) return 'start';
      // The app was updated past the local stack's release: the start page moves it.
      if (profile.kind !== 'local') return 'server';
      const upgrade = await stack.pendingUpgrade().catch(() => null);
      if (!upgrade) return 'server';
      await window.showStart(profile, { upgrade: true });
      return 'upgrade';
    },

    changeConnection: () => window.showWelcome(),

    async connectCloud() {
      if (!cloudUrl) throw new Error('OpenBots accounts are not available yet.');
      if (options.cloudSignIn && (await options.cloudSignIn.available())) {
        // Nothing is chosen until the browser comes back signed in.
        await options.cloudSignIn.start();
        return 'browser';
      }
      const profile = await profiles.setActive(CLOUD_PROFILE_ID);
      await window.openServer(profile, '/sign-in');
      return 'window';
    },

    async finishCloudSignIn(link) {
      if (!cloudUrl || !options.cloudSignIn || !options.saveToken) {
        throw new Error('OpenBots accounts are not available yet.');
      }
      const token = await options.cloudSignIn.finish(link);
      await options.saveToken(CLOUD_PROFILE_ID, token);
      const profile = await profiles.setActive(CLOUD_PROFILE_ID);
      await window.openServer(profile);
    },

    checkServer: check,

    async connectServer(input) {
      const result = await check(input);
      const added = await profiles.add({ url: result.url });
      const profile = await profiles.setActive(added.id);
      await window.openServer(profile, entryPath(result.setupRequired));
    },

    async connectPaired(link) {
      if (!options.pair) throw new Error('Pairing with another server is not available here.');
      const profile = await profiles.setActive((await options.pair(link)).id);
      await window.openServer(profile);
    },

    async connectLocal() {
      const view = await profiles.list();
      const local = view.profiles.find((p) => p.id === LOCAL_PROFILE_ID)!;
      try {
        await waitUntilReady(fetch, local.url, options.wait);
        await checkServer(fetch, local.url);
        const profile = await profiles.setActive(LOCAL_PROFILE_ID);
        // The app signs the owner in itself, and the web app goes on to setup if it is needed.
        await window.openServer(profile);
      } catch (error) {
        readable(error);
      }
    },

    info,

    async startLocal() {
      await activeLocal();
      await stack.start();
      return info();
    },

    async stopLocal() {
      const profile = await activeLocal();
      await stack.stop();
      await window.showStart(profile);
    },

    async showLocalLogs() {
      await window.showStart(await activeLocal(), { logs: true });
    },
  };
}
