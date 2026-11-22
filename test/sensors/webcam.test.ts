import { spawn } from "node:child_process";
import jpeg from "jpeg-js";
import { describe, expect, it } from "vitest";
import type { DeviceTools } from "../../src/sensors/device-kind.js";
import { startAddedDevices } from "../../src/sensors/device-kinds.js";
import { createSensorHub } from "../../src/sensors/hub.js";
import {
  ffmpegWebcamArguments,
  macCameraArguments,
  parseDshowCameras,
  webcamCommand,
  webcamEntry,
  webcamKind,
  webcamName,
} from "../../src/sensors/webcam.js";

const picture = jpeg.encode({ data: Buffer.alloc(8 * 8 * 4, 99), width: 8, height: 8 }, 80).data;

/** Runs a small Node script in place of ffmpeg, writing a picture every 50 ms. */
function fakeCamera(commands: string[][]): typeof spawn {
  return ((program: string, args: readonly string[], options: object) => {
    commands.push([program, ...args]);
    return spawn(
      process.execPath,
      [
        "-e",
        `const p = Buffer.from(${JSON.stringify(Buffer.from(picture).toString("base64"))}, "base64");
         setInterval(() => process.stdout.write(p), 50);`,
      ],
      options,
    );
  }) as unknown as typeof spawn;
}

function start(entry: Record<string, unknown>, tools: Partial<DeviceTools>) {
  const hub = createSensorHub();
  const lines: string[] = [];
  const running = startAddedDevices(
    { webcams: [webcamEntry.parse({ name: "Desk camera", ...entry })] },
    hub,
    { log: (line) => lines.push(line), retryMs: 20, ...tools },
    [webcamKind],
  );
  return { hub, running, lines, id: "webcam-desk-camera" };
}

describe("this computer's camera", () => {
  it("gives Varys the pictures ffmpeg reads from a Linux camera", async () => {
    const commands: string[][] = [];
    const { hub, running, id, lines } = start(
      { camera: "/dev/video2", framesPerSecond: 2 },
      { platform: "linux", spawn: fakeCamera(commands) },
    );
    await expect.poll(() => hub.status(id)?.camera).toBe(true);
    const frame = await hub.frameSource.latestFrame(id);
    expect(Buffer.from(frame).equals(Buffer.from(picture))).toBe(true);
    expect(commands[0]).toEqual([
      "ffmpeg",
      ...ffmpegWebcamArguments(["-f", "v4l2", "-i", "/dev/video2"], 2),
    ]);
    expect(lines).toContain("Desk camera: camera on");
    running.close();
  });

  it("reads a Windows camera by its name through DirectShow", async () => {
    const found = await webcamCommand(
      { name: "Desk camera", camera: "Integrated Camera" },
      { platform: "win32", log: () => {} },
    );
    expect(found).toEqual({
      ok: true,
      command: [
        "ffmpeg",
        ...ffmpegWebcamArguments(["-f", "dshow", "-i", "video=Integrated Camera"], 3),
      ],
    });
  });

  it("says why there is no camera on a system it can't read one on", async () => {
    const { hub, running, id, lines } = start({}, { platform: "aix" });
    await expect
      .poll(() => lines)
      .toContain("Desk camera: no camera (Varys can't read a camera on aix by itself yet)");
    expect(hub.status(id)?.camera).toBe(false);
    running.close();
  });

  it("asks the Mac's helper for the camera picked, a few pictures a second", () => {
    expect(macCameraArguments({ name: "Mac camera" })).toEqual(["--fps", "3", "--width", "640"]);
    expect(
      macCameraArguments({ name: "Mac camera", camera: "iPhone", framesPerSecond: 1 }),
    ).toEqual(["--camera", "iPhone", "--fps", "1", "--width", "640"]);
  });

  it("finds Windows' cameras in what ffmpeg lists", () => {
    const listed = [
      '[dshow @ 0000020] "Integrated Camera" (video)',
      '[dshow @ 0000020]   Alternative name "@device_pnp_\\\\?\\usb#vid"',
      '[dshow @ 0000020] "Microphone Array (Realtek)" (audio)',
      '[dshow @ 0000020] "OBS Virtual Camera" (video)',
    ].join("\r\n");
    expect(parseDshowCameras(listed)).toEqual(["Integrated Camera", "OBS Virtual Camera"]);
  });

  it("is named for the computer and checked like every device", () => {
    expect(webcamName("darwin")).toBe("Mac camera");
    expect(webcamName("linux")).toBe("Computer camera");
    expect(webcamEntry.safeParse({ name: "Mac camera", framesPerSecond: 60 }).success).toBe(false);
    expect(webcamEntry.safeParse({ name: "Mac camera", url: "x" }).success).toBe(false);
    expect(webcamKind.deviceId({ name: "Mac camera" })).toBe("webcam-mac-camera");
  });
});
