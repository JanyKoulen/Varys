---
on: user_said
phrases: [play my music, play my playlist]
timeout: 2m
tools:
  - read
  - mcp: claude_ai_Spotify/search
  - browser: [tabs_context_mcp, tabs_create_mcp, navigate, javascript_tool]
---
Find the playlist with the Spotify search tool: the one named in memory/preferences.md, or
the one the user asked for. Open its open.spotify.com link in a new Chrome tab and start it by
clicking the page's play button with JavaScript
(`document.querySelector('[data-testid="play-button"]')?.click()`).

Say "Playing your playlist." when it's running, or explain in one sentence what went wrong.
