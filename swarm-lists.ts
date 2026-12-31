import type { Choices } from "./task-map";

/** The two open lists of the Swarm settings. Their task map slots are "swarm/<list>-<n>"; rows can repeat a harness or a model. */
export type SwarmList = "worker" | "reviewer";
const SLOT = /^swarm\/(worker|reviewer)-(\d+)$/;
const place = (slot: string) => Number(SLOT.exec(slot)?.[2] ?? 0);

export const isSwarmListSlot = (slot: string) => SLOT.test(slot);

/** The rows of one list, in order. */
export function swarmList(choices: Choices, list: SwarmList): Choices {
  return Object.fromEntries(Object.entries(choices).filter(([slot]) => SLOT.exec(slot)?.[1] === list).sort(([a], [b]) => place(a) - place(b)));
}

/** The slot of a new last row. */
export const nextSwarmSlot = (choices: Choices, list: SwarmList) => `swarm/${list}-${Math.max(0, ...Object.keys(swarmList(choices, list)).map(place)) + 1}`;
