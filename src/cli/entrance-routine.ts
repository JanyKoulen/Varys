/** The routine `varys setup` writes when the routines folder is empty. */
export const entranceRoutine = `---
on: person_entered
attach_frame: true
cooldown: 30m
timeout: 3m
tools:
  - read
---
Someone just came into the room. Look at the attached camera frame.

If it looks like the person who lives here, welcome them back in a few friendly words. If
memory/ has notes about them (their name, how they like to be greeted, what they were working
on), use them.

If it's someone else, or you can't tell, say nothing.

You can make this routine do more: for example, add "- mcp: github" under tools and ask for the
number of pull requests waiting for review, or "- web" and ask for the weather.
`;
