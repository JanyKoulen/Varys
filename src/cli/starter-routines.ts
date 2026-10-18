/** Routines `varys setup` writes when the routines folder is empty. This one greets you. */
export const entranceRoutine = `---
on: person_entered
attach_frame: true
cooldown: 30m
timeout: 3m
tools:
  - read
---
Someone just came into the room. Look at the attached camera frame.

If you can see a person, welcome them back in a few friendly words. If memory/ has notes about
the people who live here (names, how they like to be greeted, what they were working on), use
them, but only name someone if you're sure it's them.

If you can't see anyone, say nothing.

You can make this routine do more: for example, add "- mcp: github" under tools and ask for the
number of pull requests waiting for review, or "- web" and ask for the weather.
`;

/** Answers "Hey Varys, …" requests. Speech is easy to fake, so it gets read-only tools. */
export const talkRoutine = `---
on: user_said
timeout: 2m
tools:
  - read
  - web
---
The user asked you something out loud. Answer it or do it, then reply in one or two short
spoken sentences. If the request needs a tool this routine doesn't have, say what you would
need instead of guessing.
`;
