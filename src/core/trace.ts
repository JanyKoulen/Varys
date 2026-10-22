/** A title with a long text under it, indented, so it reads as one entry in the trace. */
export function traceBlock(title: string, text: string): string {
  const body = text.trim().split(/\r?\n/);
  return [title, ...body.map((line) => `    ${line}`)].join("\n");
}
