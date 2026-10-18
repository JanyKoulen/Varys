import { spawnSync } from "node:child_process";

const stagedOnly = process.argv.includes("--staged");

const scans = [
  {
    label: "staged changes",
    args: ["git", "--pre-commit", "--staged", "--redact", "--no-banner", "."],
  },
];
if (!stagedOnly) {
  scans.push({ label: "full history", args: ["git", "--redact", "--no-banner", "."] });
}

for (const scan of scans) {
  console.log(`gitleaks: scanning ${scan.label}`);
  const result = spawnSync("gitleaks", scan.args, { stdio: "inherit" });
  if (result.error) {
    if (result.error.code === "ENOENT") {
      console.error(
        "gitleaks is not installed or not on PATH. Install it from https://github.com/gitleaks/gitleaks#installing",
      );
    } else {
      console.error(`gitleaks failed to start: ${result.error.message}`);
    }
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
