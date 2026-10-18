---
on: user_said
phrases: [play my music, play my playlist]
timeout: 2m
tools:
  - read
  - browser: [tabs_context_mcp, tabs_create_mcp, navigate, find, computer]
---
Open the playlist link from memory/preferences.md in Chrome and start playing it. If the page
needs a click on the play button, do that. Say "Playing your playlist." when it's running, or
explain in one sentence what went wrong.
