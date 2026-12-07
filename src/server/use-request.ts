import { errorMessage } from "../core/unknown.js";
import { normalize, type Places, parseRole, type Role, UnknownDeviceError } from "./places.js";

// A spoken request to use a device, such as "use the phone camera" or "speak from the TV",
// answered at once without the agent: the words are read here, and the place picks the device
// as `varys use` would. Words that aren't such a request, or name no device when only the verb
// hinted at one, are left to the agent.

/** Words after a request that don't name the device: "speak from the TV instead". */
const trailing = /(?: (?:please|instead|now|from now on|for now|again))+$/;
/**
 * Words that point back at something said before, not at a device: "talk through it" asks the
 * agent to explain. Part of a device's name would match them otherwise ("it" in "Kitchen").
 */
const pointsBack =
  /^(?:it|it all|all of it|that|this|that one|this one|these|those|them|there|here|me|us|you|him|her|everything|something|anything)$/;

/**
 * A request such as "use the phone camera", "switch to the kitchen speaker", "use the
 * microphone on my Mac", "speak from the TV" or "listen through my phone". Undefined when the
 * words aren't one. `named` is false when only the verb says it is a speaker or microphone,
 * so the words may mean something else when no device has that name.
 */
export function parseUseRequest(
  text: string,
): { role: Role; device: string; named: boolean } | undefined {
  const words = normalize(text).replace(/^(please |varys |hey varys )+/, "");
  const speak =
    /^(?:speak|talk|answer|reply)(?: to me)? (?:from|through|on|over|via|using) (?:the |my )?(.+)$/.exec(
      words,
    );
  const listen = /^(?:listen|hear me) (?:from|through|on|via|using|with) (?:the |my )?(.+)$/.exec(
    words,
  );
  for (const [match, role] of [
    [speak, "speaker"],
    [listen, "microphone"],
  ] as const) {
    const device = match?.[1]?.replace(trailing, "").trim();
    if (device === undefined || device === "" || pointsBack.test(device)) continue;
    // "Speak through the kitchen speaker": the device's own word for its role names it.
    const said = new RegExp(` (?:${role === "speaker" ? "speakers?" : "mics?|microphones?"})$`);
    if (said.test(` ${device}`) && device.split(" ").length > 1) {
      return { role, device: device.replace(said, ""), named: true };
    }
    return { role, device, named: false };
  }
  const match =
    /^(?:use|switch to|change to|listen (?:with|on|through)|talk (?:through|on)) (?:the |my )?(.+?) (mic|microphone|cam|camera|webcam|speaker)(?: please)?$/.exec(
      words,
    ) ??
    /^(?:use|switch to|change to) (?:the |my )?(mic|microphone|cam|camera|webcam|speaker) (?:on|of|from) (?:the |my )?(.+?)(?: please)?$/.exec(
      words,
    );
  if (match === null) return undefined;
  const [first = "", second = ""] = [match[1], match[2]];
  const firstRole = parseRole(first);
  const role = firstRole ?? parseRole(second);
  const device = firstRole === undefined ? first : second;
  if (role === undefined || device === "") return undefined;
  return { role, device, named: true };
}

/**
 * Answers a spoken "use the phone camera" itself, without the agent. Undefined when the words
 * are something else.
 */
export async function useByVoice(
  places: Pick<Places, "choose">,
  text: string,
): Promise<string | undefined> {
  const request = parseUseRequest(text);
  if (request === undefined) return undefined;
  const role = request.role;
  try {
    const choice = await places.choose(request.role, request.device);
    const name = choice.device?.name ?? request.device;
    return choice.ready
      ? `Using the ${role} of ${name}.`
      : `I'll use the ${role} of ${name} once it's on.`;
  } catch (error) {
    // "Talk on the subject of…" names no device: the words are the agent's.
    if (!request.named && error instanceof UnknownDeviceError) return undefined;
    return errorMessage(error);
  }
}
