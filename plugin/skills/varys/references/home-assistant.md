# Home Assistant

Contents: what Home Assistant adds; giving the agent the home's lights, locks and switches
through Home Assistant's own MCP server (Claude Code, Codex); a token of its own; checking it
works; using it by voice and in routines; the home's doorbells, sensors and comings and goings
as Varys events; Home Assistant's cameras.

Only for a user who already runs Home Assistant. Varys doesn't need it, and nobody should
install it just for Varys. When the user does run it, Home Assistant already reaches devices
Varys has no way into (lights, plugs, locks, thermostats, blinds, a Ring or Nest doorbell),
so the agent uses Home Assistant for them rather than anything of Varys's own.

## Giving the agent the home

Home Assistant has an MCP server of its own (since 2025.2). Once the user's agent has it, the
agent can turn things on and off, dim lights, set the heating, read what is on, and run the
user's Home Assistant scripts. Varys's own voice runs use the user's agent settings, so
"turn off the kitchen light" works out loud as soon as the agent has the server. Walk the
user through it one step at a time, and do each step you can yourself.

1. **Find Home Assistant.** Ask for its address if you can't find it:
   `http://homeassistant.local:8123` works on most home networks, and the Home Assistant app
   shows it under Settings, Companion app, Server. Use the address the user's computer reaches.
2. **Turn the server on.** In Home Assistant: Settings, Devices & services, Add integration,
   "Model Context Protocol". The user does this in the browser; it asks nothing.
3. **Choose what the agent may touch.** The agent sees and controls only what Home Assistant
   exposes to voice assistants: Settings, Voice assistants, Expose. Lights and switches are
   usually there already. Suggest leaving out locks, the alarm and the garage door unless the
   user wants them by voice.
4. **Make a token.** Best is a Home Assistant user just for the agent, not an administrator
   (Settings, People, Add person, allow login, administrator off), so the token can do no more
   than control devices. Logged in as that user, the profile's Security tab has "Long-lived
   access tokens": create one named "Varys". It is shown once and stays valid for ten years
   until deleted there. A token acts as the user who made it, so one an administrator makes
   can change everything in Home Assistant. Treat it like a password: never print it, and
   write it only where step 5 puts it.
5. **Add the server to the agent.** Use the `/api/mcp/assist` address, which offers device
   control only. Use the token rather than Home Assistant's sign-in page: Claude Code signs in
   only to servers on https, and Home Assistant on the home network is usually http.
   - **Claude Code**, for every project:
     `claude mcp add --scope user --transport http home-assistant http://homeassistant.local:8123/api/mcp/assist --header "Authorization: Bearer <token>"`.
     It lands in `~/.claude.json`, which only the user reads. Open sessions load it after a
     restart.
   - **Codex**, in `~/.codex/config.toml` (read it first, keep everything else):

     ```toml
     [mcp_servers.home-assistant]
     url = "http://homeassistant.local:8123/api/mcp/assist"
     http_headers = { Authorization = "Bearer <token>" }
     ```

   Pass the token straight from the user into the command or file, without showing it in
   your reply.
6. **Check it.** `claude mcp list` (or `codex mcp list`) should show home-assistant as
   connected. Then ask it what is on (its live context tool), or ask the user to say "Hey Varys, which
   lights are on?". A 401 means the token is wrong or deleted; nothing at the address means a
   wrong address or the integration isn't on. Tell the user in a sentence what the agent can
   do now, and that they choose what it reaches under Voice assistants, Expose.

A user who wants the agent to do more, such as writing automations or reading history, can
point it at `/api/mcp` with an administrator's token instead; it then changes Home Assistant
itself without asking. Say so before setting it up. The community
[ha-mcp](https://github.com/homeassistant-ai/ha-mcp) server goes further still.

## Using it

- **By voice:** nothing more to do. "Turn on the porch light", "is the back door locked?",
  "set the bedroom to 20 degrees" go to the agent, which calls Home Assistant.
- **In a routine:** give it the server (`- mcp: home-assistant` under `tools`), or `user` for
  everything the user's agent has. "When I walk in after dark, turn on the hall light" is a
  `person_entered` routine with that grant (see [routines.md](routines.md)).
- **Locks, alarms, garage doors:** before unlocking, disarming or opening anything, confirm out
  loud with `ask`, even when a routine asks for it. Locking and closing need no question.

## Events from the home

The other way round: Varys's Home Assistant adapter turns what happens in the home into Varys
events, so a routine runs when the doorbell rings, a door opens or someone comes home, with
the doorbell camera's picture. It needs the same kind of token as above (the same one works).

1. **Ask what it is for:** which doorbell, sensors or people, and in which place. One device
   for the whole home is fine; a camera outside gets a place of its own (see
   [setup.md](setup.md), Places), with only the entities by that door.
2. **Find the entity ids** with Home Assistant's tools if the agent has them, or ask the user
   to copy them from Settings, Entities. A doorbell's press is usually an event entity such as
   `event.front_door_ding`, its camera `camera.front_door`.
3. **Add it:**
   `varys devices add adapter "Front door" --adapter home-assistant --url http://homeassistant.local:8123 --token <token> --camera camera.front_door --entities "event.front_door_*,binary_sensor.front_door*"`.
   Leave out `--entities` for every entity, `--camera` for no picture. The reply says whether
   it came on, or what it last said (a refused token, nothing at that address).
4. **Check** with `now`: the device lists the events it can send.
5. **Make the routine** the user wanted, on one of those events (see [routines.md](routines.md)):
   `on: doorbell_pressed` with `attach_frame: true` to say who is at the door, `came_home` to
   greet someone, `door_opened` with `place: outside`.

The events: `doorbell_pressed`, `button_pressed`, `motion`, `person_seen`, `occupied`,
`door_opened`/`door_closed` (and `window_`, `garage_`, `gate_`), `locked`, `unlocked`,
`lock_jammed`, `smoke_detected`, `carbon_monoxide_detected`, `gas_detected`, `water_leak`,
`came_home`, `left_home`. Each one's data names the entity, with its id. The adapter's
README.md in the Varys folder (`adapters/home-assistant/`) has which entity gives which.

## Home Assistant's cameras

Every camera Home Assistant has, whatever its make (Ring, Nest, Arlo, Blink included), can be
a Varys camera through Home Assistant's camera address. See "Home Assistant's cameras" in
[devices.md](devices.md).
