/** The routine `varys setup` writes when the routines folder is empty: it greets you. */
export const entranceRoutine = `---
on: person_entered
greeting: "Welcome back"
attach_frame: true
model: haiku
cooldown: 30m
timeout: 3m
tools:
  - read
---
Someone just came into the room. Varys already said "Welcome back" out loud, so don't
greet them again. Look at the attached camera frame.

If you can see a person and memory/ has notes about the people who live here (names, how they
like to be greeted, what they were working on), use them, but only name someone if you're sure
it's them. If there's nothing to add, say nothing.

If you can't see anyone, say nothing.

You can make this routine do more: for example, add "- mcp: varys/say" under tools and say a
line as soon as something happens, "- mcp: github" and ask for the number of pull requests
waiting for review, or "- web" and ask for the weather.
`;
