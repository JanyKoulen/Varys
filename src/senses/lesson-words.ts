// What Varys tells the user to do in a lesson that learns their voice or face, or the face of
// someone they name, in one place.

export type LessonKind = "voice" | "face";

/** Sentences to read out loud in a voice lesson. Any speech works; these just help start. */
const voiceLessonSentences = [
  "Hey Varys, what's the weather like this afternoon?",
  "Hey Varys, tell me when someone rings the doorbell.",
  "Hey Varys, what did I miss while I was away?",
];

/** How to look at the camera in a lesson that learns the user's face, before and after it. */
export const faceLessonTip =
  "Look at the camera for a few seconds: alone in view, close, and head on.";

/** What the terminal shows before a lesson starts. */
export const lessonLines: Record<LessonKind, string[]> = {
  voice: [
    "Read these out loud, one at a time, close to the microphone (or say anything you like):",
    ...voiceLessonSentences.map((sentence) => `  "${sentence}"`),
  ],
  face: [faceLessonTip],
};

/** What Varys says to start a lesson an agent asked for without words of its own. */
export const spokenLessonWords: Record<LessonKind, string> = {
  voice: "Talk to me for about ten seconds, about anything, until you hear the tone.",
  face: "Look at the camera for a few seconds, until you hear the tone.",
};

/** What the terminal shows while the lesson listens or looks and nothing else has happened. */
export const lessonWaiting: Record<LessonKind, string> = {
  voice: "Listening…",
  face: "Looking…",
};

/** How someone the user names should look at the camera in a lesson, before and after it. */
export const personLessonTip = (name: string): string =>
  `Have ${name} look at the camera for a few seconds: close and head on, with nobody else but you in view.`;

/** What the terminal shows before a lesson that learns the face of someone the user names. */
export const personLessonLines = (name: string): string[] => [personLessonTip(name)];

/** What Varys says to start a lesson that learns the face of someone the user names. */
export const spokenPersonLessonWords = (name: string): string =>
  `${name}, look at the camera for a few seconds, until you hear the tone.`;
