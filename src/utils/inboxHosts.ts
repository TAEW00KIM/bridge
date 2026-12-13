import type { TurnRecord } from "../types";

type InboxTurnFields = Pick<TurnRecord, "id" | "role" | "delivered_via">;

/**
 * Messages a session pulled with bridge_check_inbox are stored when they were pulled, which is after the running
 * agent turn's row was created, so plain ordering draws them under that turn's final answer. Map each one to the
 * agent turn it was read in: the agent turn directly before it, with only other pulled messages in between.
 */
export function mapInboxHosts<T extends InboxTurnFields>(turns: T[]): Map<string, T[]> {
  const byHost = new Map<string, T[]>();
  let host: T | null = null;
  for (const turn of turns) {
    if (turn.role === "primary" || turn.role === "verifier") {
      host = turn;
    } else if (turn.role === "user" && turn.delivered_via === "inbox" && host) {
      const list = byHost.get(host.id);
      if (list) list.push(turn);
      else byHost.set(host.id, [turn]);
    } else {
      host = null;
    }
  }
  return byHost;
}
