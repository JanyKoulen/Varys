import type { Wakeups } from "./retry";

/** The browser coming back online, or the page being shown again after the phone slept. */
export const pageWakeups: Wakeups = (listener) => {
  const shown = () => {
    if (document.visibilityState === "visible") listener();
  };
  window.addEventListener("online", listener);
  document.addEventListener("visibilitychange", shown);
  return () => {
    window.removeEventListener("online", listener);
    document.removeEventListener("visibilitychange", shown);
  };
};
