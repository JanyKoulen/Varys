import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { keyFingerprint } from "../../server/certificate.js";
import { type Command, fail } from "../command.js";

/**
 * A one-time code for pairing a device that has no browser, such as a small board or a camera
 * bridge, with where it connects and the certificate it should expect. See docs/devices.md.
 */
export const command: Command = {
  help: [
    {
      name: "pair",
      summary:
        "Show a one-time code to pair a device that has no browser, such as a small board, and where it connects",
      details:
        "docs/devices.md describes what the device sends. To add a phone, press p in the Varys view or use Add a phone in `varys console`.",
    },
  ],
  run: async (_args, { output, client, paths, now }) => {
    try {
      const { links, expiresAt, code } = await client.pair();
      const pairingCode = code ?? new URL(links[0] ?? "https://varys/").hash.replace("#pair=", "");
      if (pairingCode === "") throw new Error("Varys sent no pairing code.");
      const minutes = Math.max(
        1,
        Math.round((expiresAt - (now ?? (() => new Date()))().getTime()) / 60_000),
      );
      output.out(`Pairing code, for one device within ${minutes} minutes:`);
      output.out(`  ${pairingCode}`);
      for (const link of links) {
        const url = new URL(link);
        output.out(`  A phone opens: ${link}`);
        output.out(`  A device connects to: wss://${url.host}/ws/sensor`);
      }
      if (links.length === 0) {
        output.out("  Varys found no network address for devices to reach it on.");
      }
      try {
        const cert = await readFile(join(paths.certs, "server.crt"), "utf8");
        output.out(`  Its key's SHA-256 fingerprint: ${keyFingerprint(cert)}`);
      } catch {
        // No certificate yet; Varys makes one when it starts.
      }
      output.out("How a device pairs and talks to Varys: docs/devices.md in the Varys folder.");
      output.out(
        "To add a phone, press p in the Varys view or use Add a phone in `varys console`.",
      );
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};
