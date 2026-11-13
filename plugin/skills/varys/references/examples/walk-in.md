---
on: person_entered
greeting: "Welcome back"
attach_frame: true
cooldown: 30m
model: haiku
timeout: 2m
tools:
  - read
  - mcp: varys/say
  - mcp: google-calendar
---
Someone just came into the room. Varys already said "Welcome back", so don't greet again.
Look at the attached camera frame. If it isn't clearly the user, say nothing.

If their next calendar event starts within two hours, say what it is and when in one short
sentence, with the varys say tool as soon as you know. Then, if memory/today.md has something
they asked to be reminded of when they came back, make that your reply; otherwise finish with
an empty reply. Don't say the calendar line again.
