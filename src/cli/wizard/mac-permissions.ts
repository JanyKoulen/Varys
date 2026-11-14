import {
  appRunningVarys,
  askPermission,
  checkPermission,
  type MacPermission,
  macPermissions,
  switchAdvice,
} from "../../agents/mac-access.js";
import { openLink } from "../../chats/desktop-app.js";
import type { Prompter } from "./prompts.js";

/** How the step reads and asks for each switch; the Mac's own by default. */
export interface MacSwitches {
  check: (id: MacPermission["id"]) => Promise<boolean | undefined>;
  ask: (id: MacPermission["id"]) => Promise<boolean | undefined>;
  openPage: (url: string) => Promise<void>;
}

export const realSwitches: MacSwitches = {
  check: (id) => checkPermission(id),
  ask: (id) => askPermission(id),
  openPage: (url) => openLink(url),
};

/**
 * Walks the user through what macOS lets Varys's chats do: shows each switch as on or off,
 * and for each they want, asks the way macOS asks or opens its page in System Settings, then
 * checks it took. The same step runs in setup and as `varys permissions`.
 */
export async function macPermissionsStep(
  p: Prompter,
  env: NodeJS.ProcessEnv,
  switches: MacSwitches = realSwitches,
): Promise<void> {
  const app = appRunningVarys(env);
  const appName = app ?? "the app you start Varys from";
  p.say(
    `macOS asks before ${appName}, where Varys and its chats run, may do these. Turn on what you want Varys to be able to do for you.`,
    "quiet",
  );
  const restart: string[] = [];
  for (const permission of macPermissions) {
    const { title, gives } = permission;
    if ((await switches.check(permission.id)) === true) {
      p.done(`${title}: on. Varys's chats can ${gives}`);
      continue;
    }
    // Automation can't be checked without macOS asking, and its dialog is the question itself.
    const want =
      permission.id === "automation" ||
      (await p.select(
        `${title}: let Varys's chats ${gives}?`,
        [
          { value: true, label: "Yes, turn it on" },
          { value: false, label: "Not now" },
        ],
        permission.recommended ? 0 : 1,
      ));
    if (want !== true) {
      p.note(`${title}: left off. \`varys permissions\` turns it on later.`);
      continue;
    }
    let on = await switches.ask(permission.id);
    if (on !== true) {
      await switches.openPage(permission.settings).catch(() => {});
      p.say(`In the System Settings page that opened, ${switchAdvice(app, title)}.`);
      if (await p.enter("Press Enter once it is on, or Esc to skip.")) {
        on =
          permission.id === "automation"
            ? await switches.ask(permission.id)
            : await switches.check(permission.id);
      }
    }
    if (on === true) {
      p.done(`${title}: on. Varys's chats can ${gives}`);
    } else if (permission.needsRestart) {
      // macOS takes these only once the app is opened again, so the check still says off.
      restart.push(title);
      p.note(`${title}: macOS uses it once you quit ${appName} and open it again.`);
    } else if (on === false) {
      p.problem(`${title} is still off.`, `To turn it on later, ${switchAdvice(app, title)}.`);
    } else {
      p.note(`${title}: couldn't check it from here. If a chat says macOS refused, turn it on.`);
    }
  }
  if (restart.length > 0) {
    p.say(
      `Quit ${appName} and open it again after setup, so ${restart.join(" and ")} can take effect.`,
    );
  }
}
