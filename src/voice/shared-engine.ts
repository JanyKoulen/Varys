/**
 * A model that runs on this computer, loaded on first use and shared by everything that needs
 * it. One sherpa-onnx engine works on one job at a time, so jobs wait their turn.
 */
export interface SharedEngine<Engine> {
  /**
   * The engine, loaded the first time it is asked for. Rejects when it can't be loaded, e.g.
   * because its model isn't downloaded yet; the next call tries again.
   */
  ready(): Promise<Engine>;
  /** Runs `job` with the engine once every job before it has finished, well or not. */
  run<Result>(job: (engine: Engine) => Promise<Result>): Promise<Result>;
}

export function sharedEngine<Engine>(load: () => Promise<Engine>): SharedEngine<Engine> {
  let engine: Promise<Engine> | undefined;
  let previous: Promise<unknown> = Promise.resolve();

  const ready = () => {
    if (engine === undefined) {
      const loading = load();
      engine = loading;
      loading.catch(() => {
        if (engine === loading) engine = undefined;
      });
    }
    return engine;
  };

  return {
    ready,
    run(job) {
      const turn = previous.then(async () => job(await ready()));
      previous = turn.catch(() => undefined);
      return turn;
    },
  };
}
