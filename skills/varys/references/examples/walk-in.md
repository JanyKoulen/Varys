---
on: person_entered
greeting: "Welcome back"
attach_frame: true
cooldown: 30m
model: haiku
timeout: 3m
tools:
  - read
  - mcp: varys/say
  - mcp: claude_ai_Spotify/search
  - mcp: claude_ai_Gmail/search_threads
  - mcp: claude_ai_Gmail/get_thread
  - browser: [tabs_context_mcp, tabs_create_mcp, navigate, javascript_tool]
---
Someone just came into the room. Varys already said "Welcome back", so don't greet again.
Look at the attached camera frame. If it isn't clearly the user, say nothing.

Find Last Christmas with the Spotify search tool and open its open.spotify.com link in a new
Chrome tab. Start it by clicking the page's play button with JavaScript
(`document.querySelector('[data-testid="play-button"]')?.click()`). As soon as it plays, use
the varys say tool to say "Last Christmas is playing".

Then search Gmail for unread mail from the last day and summarise anything new in one or two
short sentences. Say the summary with the varys say tool as soon as you have it, then finish
with an empty reply. Don't say the music line again.
