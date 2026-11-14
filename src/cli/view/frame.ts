// What one frame of the terminal view is drawn from, and what its rows open.
import type { PlacesResponse, ViewState } from "../../control/control-protocol.js";
import type { ColorLevel, Theme } from "./text.js";

/** Whether the view reaches a running Varys. */
export type Connection = "connecting" | "connected" | "not running" | "starting" | "stopping";

/** A phone pairing link and its QR code, shown over the view. */
export interface Pairing {
  link: string;
  expiresAt: number;
  /** The QR code's modules, row by row, true for dark. */
  modules: boolean[][];
}

/** The roles the devices panel picks a device for, in its order. */
export const panelRoles = ["microphone", "camera", "speaker"] as const;

/** The devices panel: which role is picked, and the place's devices as Varys last said. */
export interface DevicePanel {
  /** Index into `panelRoles`. */
  role: number;
  place?: PlacesResponse["places"][number];
}

/** Everything one frame of the view is drawn from. */
export interface Frame {
  connection: Connection;
  /** What Varys last sent; kept while reconnecting. */
  state?: ViewState;
  /** Which row of AGENTS is picked, to open with enter: 0 is Varys's own conversation. */
  selected: number;
  /** The flow of messages, or Varys's log lines. */
  pane: "flow" | "log";
  /** True when this view started Varys, so quitting stops it. */
  ownsVarys: boolean;
  /** A short message at the foot, e.g. that a session was opened. */
  notice?: string;
  /** What Varys printed while starting, shown until it answers. */
  startLog?: readonly string[];
  /** Shown over the view while pairing a phone. */
  pairing?: Pairing;
  /** Shown over the view while picking the microphone, camera and speaker. */
  devices?: DevicePanel;
  /** Shown over the view after `?`: every key and what it does. */
  help?: boolean;
}

export interface RenderOptions {
  columns: number;
  rows: number;
  now: number;
  level: ColorLevel;
  theme: Theme;
  /** The user's home folder, shown as "~". */
  home?: string;
  /** Counts up on each redraw, for what moves: the orb and the spinners. */
  tick?: number;
}

export type Session = ViewState["sessions"][number];

export type Task = ViewState["tasks"][number];

/** What a row of AGENTS opens: Varys's own conversation, a session, or a task Varys started. */
export type Openable =
  | { kind: "varys" }
  | { kind: "session"; session: Session }
  | { kind: "task"; task: Task };
