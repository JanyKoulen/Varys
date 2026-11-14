/** "08:30": the time of day on the computer's clock, 24-hour, as Varys says and writes it. */
export function clockTime(at: Date | number | string): string {
  const date = at instanceof Date ? at : new Date(at);
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}
