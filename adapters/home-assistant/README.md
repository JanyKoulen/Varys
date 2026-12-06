# Home Assistant

For a home that already runs [Home Assistant](https://www.home-assistant.io): what happens there reaches Varys as events, so a routine runs when the doorbell rings, a door opens or someone comes home, whatever the make of the doorbell or sensor (Ring, Nest, UniFi, Aqara, Frigate and the rest). With a camera set, its picture goes with each event.

## Add it

Make a long-lived access token in Home Assistant: open your profile, the Security tab, "Long-lived access tokens". A Home Assistant user just for Varys, not an administrator, is best, as the token can do whatever its user can.

```sh
varys devices add adapter "Front door" --adapter home-assistant --url http://homeassistant.local:8123 --token <token> --camera camera.front_door
```

| Setting | What it is |
|---|---|
| `token` | Required. The long-lived access token. |
| `url` | Home Assistant's address. `http://homeassistant.local:8123` unless you set it; an address copied from the browser works too. |
| `entities` | Only these entities, by id, `*` matching any part: `event.front_door_*,binary_sensor.porch_motion`. Unset is every one. |
| `camera` | A camera entity, such as `camera.front_door`, whose picture goes just before each event. |

Each device is in a place, like any other, so a routine with `place:` hears only its events. For one device by the front door and another in the garage, add two, each with its own `entities`.

## The events

The name comes from what Home Assistant says the entity is: its domain and device class.

| In Home Assistant | Event |
|---|---|
| An event entity of class `doorbell` (a doorbell pressed) | `doorbell_pressed` |
| An event entity of class `button` | `button_pressed` |
| An event entity of class `motion` | `motion`, or `person_seen` when its event names a person |
| A binary sensor of class `motion` turning on | `motion` |
| A binary sensor of class `occupancy` or `presence` turning on | `occupied`, or `person_seen` when its id names a person, as Frigate's `…_person_occupancy` does |
| A binary sensor of class `door`, `window`, `garage_door` or `opening` | `door_opened` and `door_closed`, `window_…`, `garage_…`, `opened` and `closed` |
| A cover of class `door`, `garage` or `gate`, once all the way open or closed | `door_opened`, `garage_opened`, `gate_opened`, and `…_closed` |
| A lock | `locked`, `unlocked`, `lock_jammed` |
| A binary sensor of class `smoke`, `carbon_monoxide`, `gas` or `moisture` turning on | `smoke_detected`, `carbon_monoxide_detected`, `gas_detected`, `water_leak` |
| A person coming home or leaving | `came_home`, `left_home` |

Each event's data is the entity's name, what kind of event it was when Home Assistant says, and its id: `Front door ding: ring (event.front_door_ding)`. Nothing fires for the states it finds when it starts, for an entity coming back after being unavailable, or for an old event Home Assistant restores when it restarts.

## A routine for it

`~/Varys General/routines/front-door.md`:

```md
---
on: doorbell_pressed
attach_frame: true
---
Someone rang the front door. Look at the picture and say in one sentence who is there.
```

## How it works

It logs in to Home Assistant's [WebSocket API](https://developers.home-assistant.io/docs/api/websocket/) with the token and follows the entities that can send events with `subscribe_entities`. When Home Assistant restarts or the network drops, it says so once in Varys's log and starts over by itself. A token Home Assistant refuses is not tried again, as each try is a failed login Home Assistant warns about: make a new one and add the device again.
