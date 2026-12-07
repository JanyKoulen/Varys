import { turnOver, wordsSettleMs } from "./turn-rules.js";

/**
 * One thing the user said in a conversation, until Varys has decided what to do with it. Varys
 * owns the turn: it decides when the user is done and whether the words are meant for it. The
 * live voice only hears the words, hands them on when it thinks the user is done, and may say
 * a filler such as "On it." once Varys has taken the turn.
 */
export interface Turn {
  text: string;
  startedAt: number;
  /** When its last words came in. */
  lastWordsAt: number;
  /** What the live voice replied to it. Only a filler of it is ever said: Claude answers. */
  reply: string;
  /** A filler the live voice said about it was said out loud. */
  acked: boolean;
  /** The live voice handed it on, so it thinks the user is done. Varys still decides when. */
  handedOn: boolean;
  /** What Varys decided once the user was done; undefined while they may still go on. */
  fate: "taken" | "let go" | undefined;
  /**
   * Varys already knows the user said it: the words that opened the conversation, which the
   * live voice hears again a while after they were said.
   */
  vouched: boolean;
}

/**
 * The listening part of a conversation: it gathers what the user says into turns and tells,
 * from the words and the microphone, when they are done with one. What happens to a turn then
 * is the conversation's to decide.
 */
export interface TurnTaker {
  /** The turn the user is on, until they are done with it. */
  readonly open: Turn | undefined;
  /** The turn before, which a late reply of the live voice is about. */
  readonly last: Turn | undefined;
  /** The user said more: it joins the turn they are on, or starts one. */
  heard(text: string): Turn;
  /**
   * The live voice handed the user's words on: it thinks the user is done. Resolves once Varys
   * has decided about the turn, which may be a while: not before the microphone agrees the user
   * is done.
   */
  handedOn(words: string): Promise<void>;
  /** Varys has decided about the turn: its hand-offs resolve. */
  decided(turn: Turn): void;
  /** The conversation is over: nothing more is watched, and waiting hand-offs resolve. */
  close(): void;
}

export interface TurnTakerOptions {
  now: () => number;
  /** When the microphone last heard close speech, if anything hears it for that. */
  lastCloseAt: () => number | undefined;
  /** Something hears the microphone for close speech; without it, only the words tell. */
  canTell: () => boolean;
  /**
   * Whether the user sounds done in their pause, as the turn model hears it; undefined until it
   * knows, or without one.
   */
  finished?: () => boolean | undefined;
  /** The first turn is the words that opened the conversation, which the user said. */
  vouchFirst: boolean;
  /** How often to check whether the user is done. */
  pollMs: number;
  /** The user is done with the turn. Varys decides its fate at once, then calls `decided`. */
  onOver: (turn: Turn) => void;
}

export function createTurnTaker(options: TurnTakerOptions): TurnTaker {
  const { now } = options;
  let open: Turn | undefined;
  let last: Turn | undefined;
  let vouch = options.vouchFirst;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  /** Each turn's hand-offs, waiting for Varys to decide about it. */
  const handOffs = new Map<Turn, Array<() => void>>();

  /** Checks whether the user is done with the open turn, until they are. */
  const watch = () => {
    clearTimeout(timer);
    timer = undefined;
    const turn = open;
    if (turn === undefined || closed) return;
    const over = turnOver({
      now: now(),
      text: turn.text,
      lastWordsAt: turn.lastWordsAt,
      lastCloseAt: options.lastCloseAt(),
      canTell: options.canTell(),
      handedOn: turn.handedOn,
      finished: options.finished?.(),
    });
    if (!over) {
      timer = setTimeout(watch, options.pollMs);
      timer.unref?.();
      return;
    }
    open = undefined;
    last = turn;
    options.onOver(turn);
  };

  /** Adds the words to the turn the user is on, or starts one. */
  const gather = (text: string): Turn => {
    if (open === undefined) {
      open = {
        text: "",
        startedAt: now(),
        lastWordsAt: now(),
        reply: "",
        acked: false,
        handedOn: false,
        fate: undefined,
        vouched: vouch,
      };
    }
    vouch = false;
    const turn = open;
    // Words after a pause start with no space of their own.
    const paused = now() - turn.lastWordsAt >= wordsSettleMs;
    if (paused && turn.text !== "" && !/\s$/.test(turn.text) && !/^\s/.test(text)) turn.text += " ";
    turn.text += text;
    turn.lastWordsAt = now();
    return turn;
  };

  return {
    get open() {
      return open;
    },
    get last() {
      return last;
    },
    heard(text) {
      const turn = gather(text);
      watch();
      return turn;
    },
    handedOn(words) {
      if (closed) return Promise.resolve();
      // Words handed on before their transcript came are the turn's words.
      const turn = open ?? gather(words);
      turn.handedOn = true;
      const decided = new Promise<void>((resolve) => {
        handOffs.set(turn, [...(handOffs.get(turn) ?? []), resolve]);
      });
      watch();
      return decided;
    },
    decided(turn) {
      const waitingFor = handOffs.get(turn) ?? [];
      handOffs.delete(turn);
      for (const resolve of waitingFor) resolve();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      timer = undefined;
      for (const [turn] of handOffs) this.decided(turn);
    },
  };
}
