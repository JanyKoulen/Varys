---
on: anna_arrived
attach_frame: true
tools:
  - user
  - mcp: varys/ask
cooldown: 1h
timeout: 5m
---
A camera just recognised Anna, whose face the user had Varys learn, arriving.

Look at the attached frame first. If it doesn't show someone arriving, reply with `ok: false`
and nothing more.

Text Anna "Hi! The door's open, come on in." with the user's messaging tools.

Then ask the user out loud, with the varys ask tool: "Anna's here. Want me to order her usual?"
Only on a clear yes, order what the user's past orders show she likes, and say in one sentence
what you ordered and when it arrives. On no, or no answer, do nothing more.
