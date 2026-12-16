import {
  accessibilityAdvice,
  accessibilitySettings,
  appRunningVarys,
  checkPermission,
  switchAdvice,
} from "../agents/mac-access.js";
import type { AgentStatus } from "../chats/agent-registry.js";
import type { ScreenSignals } from "../chats/on-screen.js";
import type { ScreenParts } from "../senses/observation.js";
import { COMPUTER_DEVICE_ID } from "../sensors/protocol.js";
import { createScreen } from "../sensors/screen.js";
import { createScreenContext, type ScreenContext } from "../sensors/screen-context.js";
import { createScreenControl, type ScreenControl, ScreenError } from "../sensors/screen-control.js";
import { computerScreenHands } from "../sensors/screen-hands.js";
import { windowsScreenHelperPath } from "../sensors/windows-screen.js";
import type { Places } from "../server/places.js";
import { watchComputerUse } from "./at-computer.js";

// This computer's screen, everything Varys does with it in one place: what it shows the user
// (read as a conversation starts, for "this"), Varys's hands on it for agents doing what the user
// asks out loud, the keyboard and mouse that say the user is at the computer, whether the user
// sees a chat's answer there, and pictures of it for the `watch` tool.

export interface ComputerScreenParts {
  /** Where the Mac's and Windows' screen helpers are built. */
  binDir: string;
  env: NodeJS.ProcessEnv;
  places: Pick<Places, "list" | "userAt">;
  /** Whether the user faces a place's camera now, from the faces it sees. */
  facing: (place: string, at: number) => "facing" | "away" | undefined;
  log: (line: string) => void;
}

export interface ComputerScreen {
  /** What the screen shows the user, so the turn knows what "this" is without waiting for it. */
  context: ScreenContext;
  /** Varys's hands on the screen. */
  hands: ScreenControl;
  /** What Varys can tell about the screen as a chat's turn ends, for whether the user sees it. */
  signals(agent: AgentStatus): Promise<ScreenSignals>;
  /** The screen for the `watch` tool. */
  watched: ScreenParts;
  /** Does an agent's moves on the screen; a Mac that doesn't allow it yet says how to. */
  run(...request: Parameters<ScreenControl["run"]>): Promise<string>;
  /** Resolves once the screen's helpers and commands, and any helper still being built, have gone. */
  close(): Promise<void>;
}

export function startComputerScreen(parts: ComputerScreenParts): ComputerScreen {
  const { env, places } = parts;
  // On Windows the screen's helper is built the first time it is asked for. A build under way
  // when Varys stops is stopped, and the stop waits until the compiler has exited.
  const stopping = new AbortController();
  const helperPath = windowsScreenHelperPath(
    parts.binDir,
    (line) => parts.log(line),
    stopping.signal,
  );
  let built: Promise<string | undefined> | undefined;
  const screen = createScreen(undefined, undefined, {
    windowsHelper: () => {
      built ??= helperPath();
      return built;
    },
  });
  const context = createScreenContext({
    focus: () => screen.focus(),
    idleMs: () => screen.idleMs(),
  });
  const hands = createScreenControl(
    computerScreenHands({ binDir: parts.binDir, log: (line) => parts.log(line) }),
  );
  // The keyboard and mouse in use say the user is at the computer, so it speaks while they are.
  const stopWatchingUse = watchComputerUse({
    idleMs: () => screen.idleMs(),
    userAt: (deviceId, at) => places.userAt(deviceId, at),
    // Varys's own moves on the screen are input too.
    ownUse: (at) => hands.ownInput(at),
  });
  return {
    context,
    hands,
    signals: async (agent) => {
      // The computer's own camera faces its user; a phone's elsewhere in the room doesn't.
      const atScreen = places
        .list()
        .find((place) => place.using.camera?.id === COMPUTER_DEVICE_ID)?.id;
      const [inFront, idleMs] = await Promise.all([
        agent.harnessPid === undefined ? undefined : screen.inFront(agent.harnessPid),
        screen.idleMs(),
      ]);
      const camera = atScreen === undefined ? undefined : parts.facing(atScreen, Date.now());
      return { inFront, camera, idleMs };
    },
    watched: {
      capture: () => screen.capture(),
      frontApp: () => screen.frontApp(),
      idleMs: () => screen.idleMs(),
      // Without the switch, macOS gives a picture of the desktop alone, or none.
      refusal: async () =>
        (await checkPermission("screen")) === false
          ? `Varys isn't allowed to see the screen: ${switchAdvice(appRunningVarys(), "Screen & System Audio Recording")}, then quit that app and open it again.`
          : undefined,
    },
    run: async (steps, behind) => {
      try {
        return await hands.run(steps, behind);
      } catch (error) {
        if (error instanceof ScreenError && error.code === "untrusted") {
          throw new Error(
            `macOS doesn't let Varys act on the screen yet: ${accessibilityAdvice(appRunningVarys(env))}. Open that page for the user with \`open "${accessibilitySettings}"\` and tell them in one line.`,
          );
        }
        throw error;
      }
    },
    close: async () => {
      stopWatchingUse();
      stopping.abort();
      await Promise.all([hands.close(), screen.close(), built]);
    },
  };
}
