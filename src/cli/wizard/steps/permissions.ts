import {
  appRunningVarys,
  askPermission,
  checkMicrophone,
  checkPermission,
  type MacPermission,
  type MicrophoneAccess,
  macPermissions,
  microphoneSettings,
} from "../../../agents/mac-access.js";
import { openLink } from "../../../chats/desktop-app.js";
import { listed } from "../../../core/words.js";
import { askMicrophone } from "../../../sensors/mac-audio.js";
import { parseAppConfig, readConfigFile, saveSpokenApprovals } from "../../../setup/config.js";
import type { Prompter, Toggle } from "../prompts.js";

/** How the step reads and asks for the Mac's switches; macOS's own by default. */
export interface MacSwitches {
  check: (id: MacPermission["id"]) => Promise<boolean | undefined>;
  ask: (id: MacPermission["id"]) => Promise<boolean | undefined>;
  microphone: () => Promise<MicrophoneAccess | undefined>;
  askMicrophone: (helper: string, signal: AbortSignal) => Promise<boolean | undefined>;
  openPage: (url: string) => Promise<void>;
}

export const realSwitches: MacSwitches = {
  check: (id) => checkPermission(id),
  ask: (id) => askPermission(id),
  microphone: () => checkMicrophone(),
  askMicrophone: (helper, signal) => askMicrophone(helper, { signal }),
  openPage: (url) => openLink(url),
};

export interface PermissionsDependencies {
  env: NodeJS.ProcessEnv;
  /** config.json, which keeps whether Varys asks out loud. */
  configPath: string;
  platform?: NodeJS.Platform;
  /**
   * The Mac audio helper Varys hears through, which asks for the microphone. Without it, Varys
   * hears through the console page, and Chrome asks.
   */
  helper?: string;
  switches?: MacSwitches;
}

/** Whether Varys asks out loud before a chat does something risky, as config.json says. */
async function spokenApprovals(configPath: string): Promise<boolean> {
  try {
    return parseAppConfig(await readConfigFile(configPath)).conversation.spokenApprovals;
  } catch {
    // A config.json setup can't read is reported where it is read; asking stays on meanwhile.
    return true;
  }
}

/** Resolves once `signal` aborts. */
const aborted = (signal: AbortSignal) =>
  new Promise<undefined>((resolve) =>
    signal.addEventListener("abort", () => resolve(undefined), { once: true }),
  );

const askAloud = {
  on: "Varys asks you out loud before a chat does something risky",
  off: "Risky steps wait on the chat's own screen; Varys doesn't ask out loud",
};

/**
 * One screen for what Varys may use: on a Mac, the microphone and camera it hears and sees you
 * with, the switches its chats may use your apps with, each with why and its state right now,
 * and whether Varys asks out loud before a chat does something risky. The states are read again
 * every second, so they change as the user turns switches on in System Settings. Elsewhere, only
 * the last question. The same step runs in setup and as `varys permissions`.
 */
export async function permissionsStep(
  p: Prompter,
  deps: PermissionsDependencies,
  options: { step?: string } = {},
): Promise<void> {
  p.heading("Permissions", options.step);
  if ((deps.platform ?? process.platform) !== "darwin") {
    const on = await spokenApprovals(deps.configPath);
    const answer = await p.select(
      "When a chat wants to do something risky, should Varys ask you out loud?",
      [
        { value: true, label: "Yes, ask me out loud", detail: "you answer yes or no" },
        { value: false, label: "No, leave it on the chat's screen" },
      ],
      on ? 0 : 1,
    );
    const keep = typeof answer === "boolean" ? answer : on;
    if (keep !== on) await saveSpokenApprovals(deps.configPath, keep);
    if (keep) p.done(askAloud.on);
    else p.note(askAloud.off);
    return;
  }
  await macScreen(p, deps);
}

type Row = "microphone" | "camera" | MacPermission["id"] | "approvals";

async function macScreen(p: Prompter, deps: PermissionsDependencies): Promise<void> {
  const switches = deps.switches ?? realSwitches;
  const known = appRunningVarys(deps.env);
  const app = known ?? "the app you start Varys from";
  const appName = known ?? "that app";
  // The rows have room for a few words only, so what to switch on, and where, is said here.
  const reopenFirst = listed(macPermissions.filter((m) => m.needsRestart).map(({ name }) => name));
  p.say(
    [
      known === undefined
        ? "macOS gives these switches to the app this terminal runs in, not to Varys."
        : `macOS gives these switches to the app this terminal runs in, ${known}, not to Varys.`,
      `Enter opens each one's page in System Settings: turn on ${appName} there, adding it with + if it isn't listed.`,
      `This list follows System Settings as you go, though macOS may count ${reopenFirst} only once you quit and reopen ${appName}.`,
    ].join(" "),
    "quiet",
  );

  // What is known of each switch, read again every second.
  let microphone = await switches.microphone();
  const on = new Map<MacPermission["id"], boolean | undefined>();
  /** Switches macOS was asked for with its own question; it asks once, then only says. */
  const asked = new Set<Row>();
  /** Switches whose page in System Settings was opened. */
  const visited = new Set<Row>();
  let aloud = await spokenApprovals(deps.configPath);
  const read = async () => {
    microphone = await switches.microphone();
    for (const { id } of macPermissions) {
      // Automation can be read only by asking, which shows nothing once it was answered.
      if (id !== "automation") on.set(id, await switches.check(id));
      else if (asked.has(id)) on.set(id, await switches.ask(id));
    }
  };
  await read();

  const microphoneRow = (): Toggle<Row> => {
    const why = 'hears "Hey Varys" and what you say next';
    const base = {
      value: "microphone" as const,
      group: "To hear and see you",
      label: "Microphone",
    };
    if (deps.helper === undefined) {
      return { ...base, state: "unknown", status: "in Chrome", detail: "Chrome asks for it" };
    }
    if (microphone === "allowed") return { ...base, state: "on", status: "on", detail: why };
    if (microphone === "denied") {
      return {
        ...base,
        state: "off",
        status: "off",
        detail: visited.has("microphone") ? `turn on ${appName} there, then come back` : why,
        action: "Enter opens System Settings",
      };
    }
    return {
      ...base,
      state: "unknown",
      status: "not asked",
      detail: why,
      action: "Enter asks macOS",
      busy: "Answer macOS's question about the microphone",
    };
  };

  const switchRow = (permission: MacPermission, first: boolean): Toggle<Row> => {
    const { id, name, why, needsRestart } = permission;
    const base = {
      value: id,
      label: name,
      ...(first ? { group: "For your agents' chats, if you want them" } : {}),
    };
    const state = on.get(id);
    if (state === true) return { ...base, state: "on", status: "on", detail: why };
    // macOS has its own question for these, which it asks only once.
    const question = id !== "files" && !asked.has(id);
    // Once its page is open, the row says what to switch on there, in as few words as fit. The
    // state is read again every second, so a switch macOS takes at once shows here as on; one it
    // takes only once the app starts again stays off until then.
    const there = needsRestart ? `turn on ${appName}, or reopen it` : `turn on ${appName} there`;
    return {
      ...base,
      state: state === false ? "off" : "unknown",
      status: state === false ? "off" : visited.has(id) ? "not on yet" : "not asked",
      detail: visited.has(id) ? there : why,
      action: question ? "Enter asks macOS" : "Enter opens System Settings",
      ...(question ? { busy: `Answer macOS's question about ${name}` } : {}),
    };
  };

  const rows = (): Toggle<Row>[] => [
    microphoneRow(),
    {
      value: "camera",
      label: "Camera",
      state: "unknown",
      status: "in Chrome",
      detail: "sees you come and go; Chrome asks for it",
    },
    ...macPermissions.map((permission, index) => switchRow(permission, index === 0)),
    {
      value: "approvals",
      group: "When a chat wants to do something risky",
      label: "Ask me out loud",
      state: aloud ? "on" : "off",
      status: aloud ? "on" : "off",
      detail: aloud ? "Varys reads it out, you say yes or no" : "it waits on the chat's screen",
      action: aloud ? "Enter turns it off" : "Enter turns it on",
    },
  ];

  const openPage = async (row: Row, url: string) => {
    visited.add(row);
    await switches.openPage(url).catch(() => {});
  };

  await p.toggles<Row>({
    rows,
    refresh: read,
    leave: "Continue",
    async act(row, signal) {
      if (row === "approvals") {
        aloud = !aloud;
        await saveSpokenApprovals(deps.configPath, aloud);
      } else if (row === "microphone") {
        if (microphone === "unasked" && deps.helper !== undefined) {
          const allowed = await switches.askMicrophone(deps.helper, signal);
          if (allowed !== undefined) microphone = allowed ? "allowed" : "denied";
        } else {
          await openPage(row, microphoneSettings);
        }
      } else if (row !== "camera") {
        const permission = macPermissions.find(({ id }) => id === row);
        if (permission === undefined) return;
        if (row !== "files" && !asked.has(row)) {
          asked.add(row);
          // Esc stops waiting for macOS's question, which stays up until answered.
          const answer = await Promise.race([switches.ask(row), aborted(signal)]);
          if (signal.aborted) return;
          on.set(row, answer);
          if (answer === true) return;
        }
        await openPage(row, permission.settings);
      }
    },
  });

  // What came of it, kept on screen once the step folds.
  const names = macPermissions.map((permission) => ({ ...permission, on: on.get(permission.id) }));
  const turnedOn = [
    ...(microphone === "allowed" ? ["Microphone"] : []),
    ...names.filter((permission) => permission.on === true).map(({ name }) => name),
  ];
  const reopen = names
    .filter((permission) => permission.on !== true && permission.needsRestart)
    .filter((permission) => visited.has(permission.id));
  const left = names.filter((permission) => permission.on !== true && !reopen.includes(permission));
  if (turnedOn.length > 0) p.done(`On: ${listed(turnedOn)}`);
  if (deps.helper !== undefined && (microphone === "denied" || microphone === "unasked")) {
    p.note(
      microphone === "denied"
        ? `Varys can't hear you through this Mac until the Microphone is on for ${app}.`
        : "macOS asks for the microphone when Varys first listens.",
    );
  }
  if (left.length > 0) {
    p.note(`Left off: ${listed(left.map(({ name }) => name))}. \`varys permissions\` changes it.`);
  }
  if (reopen.length > 0) p.note(reopenNote(reopen, appRunningVarys(deps.env)));
  if (aloud) p.done(askAloud.on);
  else p.note(askAloud.off);
}

/**
 * Why the app has to start again, and which: macOS gives these switches to the app the terminal
 * runs in, such as Visual Studio Code, not to Varys, and the app picks them up when it starts.
 */
function reopenNote(reopen: readonly MacPermission[], app: string | undefined): string {
  const names = listed(reopen.map(({ name }) => name));
  const them = reopen.length === 1 ? "it" : "them";
  return app === undefined
    ? `If you turned on ${names}, quit the app this terminal runs in and open it again, then run \`varys permissions\`. macOS gives ${them} to that app, not to Varys, and some apps only pick ${them} up when they start.`
    : `If you turned on ${names} for ${app}, quit ${app} and open it again, then run \`varys permissions\`. macOS gives ${them} to the app this terminal runs in, not to Varys, and ${app} only picks ${them} up when it starts.`;
}
