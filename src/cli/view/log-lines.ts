// How the lines `varys start` prints look in a terminal: the time faint, what you said and what
// Varys said stand out, agents' steps in their colour, what is off in red, the noise dimmed.
import { agentTone, type Paint, type Tone, withoutControls } from "./text.js";

/** "21:40:44  " at the front of a timestamped line. */
const stamped = /^(\d\d:\d\d:\d\d)( {2})(.*)$/s;

/** `<who> heard: "<words>"`, `Varys: "<words>"`, `<agent> +2.8s <step>`, `<device> is <state>`. */
const heard = /^(.* heard: )(".*")(.*)$/s;
const said = /^(Varys: )(".*")(.*)$/s;
const step = /^(\S+) (\+\d+(?:\.\d+)?s) (.*)$/s;
const state = /^(.+) is (idle|listening|talking|working|speaking|asking|ready)$/;
const answered = /^(\S+) (answered|kept quiet|failed|timed out)( after .*)$/s;

const stateTones: Record<string, Tone> = {
  idle: "quiet",
  ready: "quiet",
  listening: "listen",
  talking: "listen",
  asking: "bad",
  working: "work",
  speaking: "speak",
};

/** The words of a line without its time, coloured by what they say. */
function body(text: string, paint: Paint): string {
  let match = heard.exec(text);
  if (match !== null) {
    return `${paint(match[1] ?? "", "listen")}${paint(match[2] ?? "", "ink", true)}${paint(match[3] ?? "", "quiet")}`;
  }
  match = said.exec(text);
  if (match !== null) {
    return `${paint(match[1] ?? "", "speak", true)}${paint(match[2] ?? "", "speak")}${paint(match[3] ?? "", "quiet")}`;
  }
  match = answered.exec(text);
  if (match !== null) {
    const tone: Tone =
      match[2] === "answered" ? "good" : match[2] === "kept quiet" ? "quiet" : "bad";
    return `${paint(match[1] ?? "", agentTone(match[1] ?? ""), true)} ${paint(match[2] ?? "", tone, true)}${paint(match[3] ?? "", "quiet")}`;
  }
  match = step.exec(text);
  if (match !== null) {
    const rest = match[3] ?? "";
    const tone: Tone = /^(failed|error|timed out)/.test(rest) ? "bad" : "work";
    return `${paint(match[1] ?? "", agentTone(match[1] ?? ""), true)} ${paint(match[2] ?? "", "faint")} ${paint(rest, tone)}`;
  }
  match = state.exec(text);
  if (match !== null) {
    const word = match[2] ?? "";
    return `${paint(`${match[1] ?? ""} is `, "faint")}${paint(word, stateTones[word] ?? "quiet")}`;
  }
  if (/^(timing of|stayed quiet|already learned|learned more|voice request done|\+\d)/.test(text)) {
    return paint(text, "quiet");
  }
  return paint(text, "ink");
}

/**
 * One line `varys start` prints, coloured for a terminal. What it says is unchanged, so the
 * trace file and `varys doctor` read the same words; control codes in it, which an agent's tool
 * input or a device name could carry, are taken out first.
 */
export function paintLogLine(line: string, paint: Paint): string {
  const text = withoutControls(line);
  if (/^\s+! /.test(text)) {
    const at = text.indexOf("!");
    return `${text.slice(0, at)}${paint("!", "bad", true)}${paint(text.slice(at + 1), "bad")}`;
  }
  if (/^\s+server: /.test(text)) return paint(text, "faint");
  if (text === "Varys is running." || text === "Starting Varys…") return paint(text, "brand", true);
  const label = /^( {2})([A-Z][a-z]+:)( +)(.*)$/s.exec(text);
  if (label !== null) {
    return `${label[1]}${paint(label[2] ?? "", "brand")}${label[3]}${paint(label[4] ?? "", label[4] === "off" ? "bad" : "ink")}`;
  }
  const match = stamped.exec(text);
  if (match === null) return paint(text, /^\s/.test(text) ? "quiet" : "ink");
  return `${paint(match[1] ?? "", "faint")}${match[2]}${body(match[3] ?? "", paint)}`;
}
