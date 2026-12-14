/** Pure decisions used by the five-act demo script, kept separate for unit tests. */

/** The demo registers this many jurors by default (one more than the default panel of three). */
export const DEMO_JUROR_TARGET = 4;

export interface DemoJurorPlan {
  /** Addresses already registered that the run will use as-is. */
  reuseRegistered: string[];
  /** Demo-owned addresses this run still needs to register. */
  toRegister: string[];
}

/**
 * If the contract already holds at least `target` jurors, reuse the whole registry
 * instead of registering more. Otherwise keep the existing jurors and top the registry
 * up to `target` with demo-owned accounts that are not registered yet.
 */
export function planDemoJurors(options: {
  registered: string[];
  demoJurors: string[];
  target?: number;
}): DemoJurorPlan {
  const target = options.target ?? DEMO_JUROR_TARGET;
  const reuseRegistered = options.registered.slice();
  if (reuseRegistered.length >= target) {
    return { reuseRegistered, toRegister: [] };
  }
  const known = new Set(reuseRegistered);
  const toRegister: string[] = [];
  for (const address of options.demoJurors) {
    if (reuseRegistered.length + toRegister.length >= target) break;
    if (known.has(address)) continue;
    toRegister.push(address);
    known.add(address);
  }
  return { reuseRegistered, toRegister };
}

/** A strict majority of the panel is required before the contract settles early. */
export function panelHasMajority(controlled: number, panelSize: number): boolean {
  return controlled > panelSize / 2;
}

/** Count only the actors that actually received a friendbot transaction. */
export function friendbotCalls(actors: Array<{ friendbotTx: string | null }>): number {
  return actors.filter((actor) => actor.friendbotTx !== null).length;
}
