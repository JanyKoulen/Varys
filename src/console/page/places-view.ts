import type { ConsoleClientMessage, ConsolePlace } from "../protocol";
import { create } from "./dom";

const roleLabels = { microphone: "Microphone", camera: "Camera", speaker: "Speaker" } as const;
type Role = keyof typeof roleLabels;
const automatic = "";

function roleSelect(
  place: ConsolePlace,
  role: Role,
  send: (message: ConsoleClientMessage) => void,
): HTMLLabelElement {
  const select = create("select");
  const using = place.using[role];
  select.append(
    new Option(
      using === undefined ? "Automatic (none on)" : `Automatic (${using.name})`,
      automatic,
    ),
  );
  const chosen = place.chosen[role];
  const ready = place.options[role];
  // The chosen speaker plays something, such as music: Varys speaks from another meanwhile.
  const playing = role === "speaker" ? place.playing : undefined;
  for (const device of ready) {
    const label =
      device.id === playing?.id && using !== undefined
        ? `${device.name} (playing, so using ${using.name})`
        : device.name;
    select.append(new Option(label, device.id));
  }
  if (chosen !== undefined) {
    const match = ready.find((device) => device.id === chosen || device.name === chosen);
    if (match === undefined) {
      // Picked but not connected now: Varys uses it again once it is.
      select.append(new Option(`${chosen} (not connected)`, chosen));
      select.value = chosen;
    } else {
      select.value = match.id;
    }
  }
  select.addEventListener("change", () => {
    send({
      type: "use",
      place: place.id,
      role,
      ...(select.value === automatic ? {} : { deviceId: select.value }),
    });
  });
  return create("label", { text: roleLabels[role] }, select);
}

/** One row of microphone, camera and speaker pickers per place. */
export function placeItems(
  places: ConsolePlace[],
  send: (message: ConsoleClientMessage) => void,
): HTMLElement[] {
  const several = places.length > 1;
  return places.map((place) =>
    create(
      "div",
      { className: "place" },
      ...(several ? [create("h3", { text: place.id })] : []),
      create(
        "div",
        { className: "pickers" },
        ...(["microphone", "camera", "speaker"] as const).map((role) =>
          roleSelect(place, role, send),
        ),
      ),
    ),
  );
}
