import { errorCode } from "../core/unknown.js";

/**
 * Why Varys couldn't open its port, and what to do, for the two reasons a person can fix; else
 * undefined. Node's own words ("listen EADDRINUSE: address already in use 0.0.0.0:8443") say
 * neither who has the port nor what to do next.
 */
export function portProblem(
  error: unknown,
  port: number,
  platform: NodeJS.Platform = process.platform,
): Error | undefined {
  const code = errorCode(error);
  if (code === "EADDRINUSE") {
    const who =
      platform === "win32" ? `\`netstat -ano | findstr :${port}\`` : `\`lsof -i :${port}\``;
    return new Error(
      `Another program already uses port ${port}, which Varys needs for phones and the console. ${who} shows which one: close it and start Varys again, or start on another port with \`varys start --port ${port === 8444 ? 8445 : 8444}\`.`,
      { cause: error },
    );
  }
  if (code === "EACCES" && port < 1024) {
    return new Error(
      `This computer doesn't let Varys open port ${port}: ports below 1024 need administrator rights. Pick a higher one, such as \`varys start --port 8443\`.`,
      { cause: error },
    );
  }
  return undefined;
}
