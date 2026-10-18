import { join } from "node:path";
import { z } from "zod";
import type { VarysPaths } from "../core/paths.js";

/**
 * The running Varys process listens on 127.0.0.1 for the `varys` CLI and MCP server. It writes
 * its port and a random token to this file (mode 600), so other users, other machines and web
 * pages can't make it speak.
 */
export function controlFilePath(paths: Pick<VarysPaths, "home">): string {
  return join(paths.home, "control.json");
}

export const controlInfoSchema = z.object({
  port: z.number().int().min(1).max(65535),
  token: z.string().min(32),
});

export type ControlInfo = z.infer<typeof controlInfoSchema>;

const deviceId = z.string().min(1).max(128).optional();

export const sayRequestSchema = z.object({ text: z.string().min(1).max(2000), deviceId });
export const lookRequestSchema = z.object({ deviceId });
export const askRequestSchema = z.object({
  question: z.string().min(1).max(500),
  deviceId,
  /** Who is asking, e.g. "Claude", so the user knows whom they're answering. */
  from: z.string().min(1).max(40).optional(),
  /** Read word for word, e.g. a permission question, never rephrased by a live model. */
  exact: z.boolean().optional(),
  timeoutMs: z.number().int().min(1000).max(300_000).default(60_000),
});
export const notifyRequestSchema = z.object({
  source: z.string().min(1).max(64),
  message: z.string().min(1).max(4000),
});
export const askResponseSchema = z.object({ answer: z.string() });
export const errorResponseSchema = z.object({ error: z.string() });

export type SayRequest = z.infer<typeof sayRequestSchema>;
export type LookRequest = z.infer<typeof lookRequestSchema>;
export type AskRequest = z.input<typeof askRequestSchema>;
export type NotifyRequest = z.infer<typeof notifyRequestSchema>;
