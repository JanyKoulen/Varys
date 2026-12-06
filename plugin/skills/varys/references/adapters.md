# Connecting something new

When a device fits none of the ways in [devices.md](devices.md), such as a doorbell that only
talks to its maker's cloud, a hub, a button, or a sensor on a USB stick, it joins through an
adapter: a small program Varys runs that speaks Varys's device protocol on its input and
output. Varys stays the same; the adapter is a folder anyone can share.

1. **Look for an easier road first.** `varys adapters` lists the adapters there are, with their
   settings. A camera with an address, a bridge the user already runs (Home Assistant, go2rtc,
   Frigate) or the `webhook` adapter may already do it: `webhook` turns a call to a web address
   into an event, so anything that can call one, such as an automation in the device's own app,
   can tell Varys "doorbell_pressed".
2. **Otherwise write one** from the device's docs or a library for it, in
   `~/.varys/adapters/<name>/`: an `adapter.json` and the program. docs/devices.md in the Varys
   folder, section "9. Adapters", is the whole contract, and `adapters/webhook` in the Varys
   folder is a short example to copy. In short: write `{"type":"hello","protocol":1}`, read the
   `welcome` line with the settings, write a `status` that says what it has and which events it
   may send, then a frame right before each event it sends. Logs go to its error output, never
   the token. JavaScript run with `node` needs nothing installed.
3. **Check it:** `varys adapters check <name> --<setting> <value> …`, with the user doing the
   thing it reports (ringing the bell) while it runs, `--seconds 30` if they need longer. Fix
   whatever it marks as failed and check again.
4. **Ask the user once, on the real device.** A check can pass while the adapter reports the
   wrong thing. Show the picture the check saved and ask whether it's the right view, or ask
   whether the event came when they did it. One yes or no.
5. **Add it** with the line the check prints, `varys devices add adapter "<name>" --adapter
   <adapter> …`, and offer a routine on its event (`on: doorbell_pressed`, `attach_frame:
   true`; see [routines.md](routines.md)).

An adapter runs as the user, like any program. Before running one someone else wrote, read what
it runs and tell the user where it came from; never install one the user didn't ask for. Secret
settings stay in `~/.varys/config.json`; never print them back.
