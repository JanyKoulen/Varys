import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Runs a program in a real pseudo-terminal, as a person meets it: raw mode, keys as the terminal
// sends them, the screen it draws and how it leaves the terminal. Python's pty module opens the
// terminal, so no native Node module is needed; where Python or a pty is missing (Windows), tests
// using it skip.

/**
 * Starts argv[3:] on a new pty of argv[1] rows and argv[2] columns, passes stdin to it as typed
 * keys and its screen to stdout. Closing stdin closes the window. Once the program ends, says on
 * stderr how it ended and whether it left the terminal cooked (line by line, echoing), raw, or
 * closed when its window was.
 */
const driver = `
import fcntl, os, select, struct, sys, termios
rows, cols, argv = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
master, slave = os.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
pid = os.fork()
if pid == 0:
    os.close(master)
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    for fd in (0, 1, 2):
        os.dup2(slave, fd)
    os.close(slave)
    os.execvp(argv[0], argv)
status = None
while status is None:
    watched = [] if master is None else [master, 0]
    ready = select.select(watched, [], [], 0.02)[0]
    if master in ready:
        os.write(1, os.read(master, 65536))
    if 0 in ready:
        keys = os.read(0, 1024)
        if keys:
            os.write(master, keys)
        else:
            os.close(master)
            master = None
    done, code = os.waitpid(pid, os.WNOHANG)
    if done:
        status = code
# What the program wrote last. Once it has ended, macOS keeps saying there is more to read and
# gives nothing, so an empty read ends this too.
while master is not None and select.select([master], [], [], 0)[0]:
    try:
        rest = os.read(master, 65536)
    except OSError:
        break
    if not rest:
        break
    os.write(1, rest)
def mode(fd):
    lflag = termios.tcgetattr(fd)[3]
    return "cooked" if lflag & termios.ICANON and lflag & termios.ECHO else "raw"
try:
    terminal = mode(slave)
except termios.error:
    # Once the program has ended, macOS takes its terminal back from every process, so the mode
    # it left is read from the other side, which shares it there. With the window closed, none.
    try:
        terminal = "closed" if master is None else mode(master)
    except termios.error:
        terminal = "closed"
ended = "code %d" % os.WEXITSTATUS(status) if os.WIFEXITED(status) else "signal %d" % os.WTERMSIG(status)
sys.stderr.write("ended: %s\\nterminal: %s\\n" % (ended, terminal))
`;

/** Why pseudo-terminal tests can't run here, or undefined when they can. */
export const noPseudoTerminal: string | undefined =
  process.platform === "win32"
    ? "Windows has no pty"
    : spawnSync("python3", ["-c", "import pty, termios"]).status === 0
      ? undefined
      : "python3 with its pty module isn't installed";

export interface Ended {
  /** "code 0", or "signal 9" when a signal ended the program. */
  how: string;
  terminal: "cooked" | "raw" | "closed";
}

export interface PseudoTerminal {
  /** What the program has drawn so far, without colours and cursor moves. */
  screen(): string;
  /** What the program has written so far, as written. */
  written(): string;
  /** Sends keys, as the terminal sends them: "\x1b" for Esc, "\x03" for Ctrl+C. */
  press(keys: string): void;
  /**
   * Resolves once `text` is drawn after the first `from` characters of the screen, with where it
   * ends; rejects if the program ends first or `timeoutMs` passes.
   */
  waitFor(text: string, from?: number, timeoutMs?: number): Promise<number>;
  /** Closes the window, as a person closing the terminal does. */
  close(): void;
  /** Resolves once the program has ended; rejects if it is still running after `timeoutMs`. */
  ended(timeoutMs?: number): Promise<Ended>;
  /** Ends it all at once, for cleaning up. */
  kill(): void;
}

// Colours, cursor moves and modes, and anything else after an escape.
const escapes = new RegExp(`${String.fromCharCode(27)}(\\[[0-?]*[ -/]*[@-~]|.)`, "g");

/** Runs `argv` in a pseudo-terminal of `rows` by `columns`. */
export function openPseudoTerminal(
  argv: readonly string[],
  options: { env: NodeJS.ProcessEnv; rows?: number; columns?: number },
): PseudoTerminal {
  const child = spawn(
    "python3",
    ["-c", driver, String(options.rows ?? 30), String(options.columns ?? 100), ...argv],
    { env: options.env, stdio: ["pipe", "pipe", "pipe"] },
  );
  let written = "";
  let report = "";
  const waiting = new Set<() => void>();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    written += chunk;
    for (const check of waiting) check();
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    report += chunk;
  });
  // The driver writing to a program that has ended, or being killed, isn't the test's failure.
  child.stdin.on("error", () => {});
  const finished = new Promise<Ended>((done, failed) => {
    child.once("error", failed);
    child.once("close", () => {
      const how = /^ended: (.+)$/m.exec(report)?.[1];
      const terminal = /^terminal: (cooked|raw|closed)$/m.exec(report)?.[1];
      if (
        how === undefined ||
        (terminal !== "cooked" && terminal !== "raw" && terminal !== "closed")
      ) {
        failed(new Error(`the pseudo-terminal failed:\n${report}`));
      } else {
        done({ how, terminal });
      }
      for (const check of waiting) check();
    });
  });
  // Seen as handled until a test waits on it.
  finished.catch(() => {});
  const screen = () => written.replace(escapes, "");
  /** The last lines drawn, to say what was on the screen when a test fails. */
  const shown = () =>
    screen()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .slice(-6)
      .join("\n");

  return {
    screen,
    written: () => written,
    press: (keys) => child.stdin.write(keys),
    waitFor: (text, from = 0, timeoutMs = 10_000) =>
      new Promise((done, failed) => {
        const check = () => {
          const at = screen().indexOf(text, from);
          if (at !== -1) finish(() => done(at + text.length));
          else if (child.exitCode !== null || child.signalCode !== null) {
            finish(() => failed(new Error(`ended before "${text}":\n${shown()}\n${report}`)));
          }
        };
        const finish = (then: () => void) => {
          clearTimeout(timer);
          waiting.delete(check);
          then();
        };
        const timer = setTimeout(
          () => finish(() => failed(new Error(`no "${text}" in ${timeoutMs} ms:\n${shown()}`))),
          timeoutMs,
        );
        waiting.add(check);
        check();
      }),
    close: () => child.stdin.end(),
    ended: (timeoutMs = 10_000) => {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, failed) => {
        timer = setTimeout(
          () => failed(new Error(`still running after ${timeoutMs} ms, showing:\n${shown()}`)),
          timeoutMs,
        );
      });
      return Promise.race([finished, late]).finally(() => clearTimeout(timer));
    },
    kill: () => child.kill("SIGKILL"),
  };
}

/**
 * Compiles Varys's command line from the sources as `npm run build` does, into a fresh folder laid
 * out like the repository, so a test runs today's code as built and never an old dist/. Gives back
 * the path of its cli/main.js and a function that removes it.
 */
export async function buildCli(): Promise<{ main: string; remove: () => Promise<void> }> {
  const root = resolve(import.meta.dirname, "..", "..");
  const folder = await mkdtemp(join(tmpdir(), "varys-cli-"));
  // Its package.json makes the files ES modules and its node_modules gives them their packages.
  for (const name of ["package.json", "node_modules"]) {
    await symlink(join(root, name), join(folder, name));
  }
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  const built = await new Promise<{ code: number | null; output: string }>((done) => {
    const compile = spawn(
      process.execPath,
      [tsc, "-p", join(root, "tsconfig.build.json"), "--outDir", join(folder, "dist")],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    compile.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    compile.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    compile.once("close", (code) => done({ code, output }));
  });
  const remove = () => rm(folder, { recursive: true, force: true });
  if (built.code !== 0) {
    await remove();
    throw new Error(`the build failed:\n${built.output}`);
  }
  return { main: join(folder, "dist", "cli", "main.js"), remove };
}
