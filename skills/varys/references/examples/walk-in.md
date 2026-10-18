---
on: person_entered
greeting: "Welcome back, User One"
attach_frame: true
cooldown: 30m
timeout: 3m
tools:
  - read
  - mcp: varys/say
  - browser: [tabs_context_mcp, tabs_create_mcp, navigate, find, computer]
---
Someone just came into the room. Varys already said "Welcome back, User One", so don't greet
again. Look at the attached camera frame. If it isn't clearly the user, say nothing.

Open Spotify in Chrome and play Last Christmas. As soon as the music starts, use the varys
say tool to say "Last Christmas is playing". Then open Gmail and summarise anything new in
one or two short sentences. That summary is your reply. Don't say the music line again.
