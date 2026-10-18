---
on: schedule
at: "08:30"
days: [mon, tue, wed, thu, fri]
timeout: 3m
tools:
  - read
  - mcp: google-calendar
  - web
---
Give me a short morning briefing: today's first meeting and when it starts, and the weather
for the rest of the day. Use memory/today.md if there's anything from yesterday worth
mentioning. Two sentences at most.
