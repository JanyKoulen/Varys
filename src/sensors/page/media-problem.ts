/**
 * Why the camera or microphone didn't start, and what to do about it. The browser's own words
 * ("NotReadableError: Could not start video source") name the error, not the fix.
 */
export function mediaProblem(error: unknown, secure: boolean): string {
  // On a page that isn't secure the browser leaves out the camera altogether, so asking for it
  // fails as reading a property of undefined.
  if (!secure || (error instanceof DOMException && error.name === "SecurityError")) {
    return "The browser lets only a secure page use the camera and microphone. Open this page from the QR code or the link Varys shows.";
  }
  const name = error instanceof DOMException ? error.name : undefined;
  switch (name) {
    case "NotAllowedError":
      return "Camera and microphone access was denied. Allow it for this page in the browser's site settings, then try again.";
    case "NotFoundError":
      return "The browser found no camera or microphone. Connect one, or pick another in the list, then try again.";
    case "NotReadableError":
    case "AbortError":
      return "The camera or microphone is busy: another app or tab is using it. Close that one, then try again.";
    case "OverconstrainedError":
      return "The camera or microphone picked in the list isn't there anymore. Pick another one, then try again.";
    default:
      return `Could not start the camera or microphone: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Varys's voice couldn't play, as browsers keep a page quiet until the user taps it. */
export const voiceBlocked =
  "The browser kept Varys's voice muted. Tap anywhere on the page to hear it.";
