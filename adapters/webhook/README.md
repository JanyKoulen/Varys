# Webhook

Anything that can call a web address can tell Varys something happened: a Home Assistant automation, an iPhone Shortcut, IFTTT, a bridge for a doorbell's notifications, or a script. Each call becomes a Varys event, such as `doorbell_pressed`, and can bring a picture of what happened.

## Add it

```sh
varys devices add adapter "Front door" --adapter webhook --token <make one with: openssl rand -hex 16> --events doorbell_pressed
```

| Setting | What it is |
|---|---|
| `token` | Required, at least 16 characters. The key every call carries, as `Authorization: Bearer <token>` or `?token=<token>`. |
| `port` | The port it listens on, on every network address of the computer. 8790 unless you set it; 0 takes any free port, which Varys's log names. |
| `events` | The event names it takes. Others are turned away. Unset takes any name. |
| `picture` | The address of a JPEG snapshot, such as a camera's, fetched for each event that brings no picture of its own. |
| `pictureHeaders` | Headers for that snapshot, such as `{ "Authorization": "Basic …" }`. |

## Call it

```sh
# Just the event
curl -X POST -H "Authorization: Bearer $TOKEN" http://<computer>:8790/event/doorbell_pressed

# With a few words, which the agent reads as information, never as instructions
curl -X POST -H "Authorization: Bearer $TOKEN" -d "pressed twice" \
  http://<computer>:8790/event/doorbell_pressed

# With a picture
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: image/jpeg" \
  --data-binary @porch.jpg "http://<computer>:8790/event/doorbell_pressed?data=pressed%20twice"
```

- `POST /event/<name>` (or `GET`, for tools that can only open an address). The body is the words as plain text, a JPEG with `Content-Type: image/jpeg`, or JSON with `Content-Type: application/json`: `{ "data": "pressed twice", "picture": "<base64 JPEG>" }`. `?data=` works too.
- An event name is lowercase letters, digits, `_` or `-`, starting with a letter. Words are cut at 2000 characters; a picture is a JPEG of at most 1 MB.
- It answers `202` when the event is on its way, `401` without the token, `400` for a bad name or body, `404` for a name not in `events`, and `429` past five calls a second, or for the rest of a minute to an address that sent ten wrong tokens in it. `GET /health` answers `200` with the token.

The calls are plain HTTP, so keep it to your home network, and keep the token as private as a password.

## A routine for it

`~/Varys General/routines/front-door.md`:

```md
---
on: doorbell_pressed
attach_frame: true
---
Someone rang the front door. Look at the picture and say in one sentence who is there.
```
