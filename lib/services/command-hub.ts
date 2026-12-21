import { routeKey } from "../mqtt/transport";
import type { Route } from "../mqtt/transport";
import type { CommandService } from "./command-service";

export interface CommandLease {
  service: CommandService;
  release(): void;
}

/** One command service per installation, shared by its devices, so at most one write is ever outstanding. */
export class CommandHub {
  private readonly entries = new Map<string, { service: CommandService; holders: number }>();

  constructor(private readonly create: (route: Route) => CommandService) {}

  acquire(route: Route): CommandLease {
    const key = routeKey(route);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { service: this.create(route), holders: 0 };
      this.entries.set(key, entry);
    }
    entry.holders++;
    const held = entry;
    let released = false;
    return {
      service: held.service,
      release: () => {
        if (released) return;
        released = true;
        held.holders--;
        if (held.holders > 0 || this.entries.get(key) !== held) return;
        this.entries.delete(key);
        held.service.dispose();
      },
    };
  }

  dispose(): void {
    for (const entry of this.entries.values()) entry.service.dispose();
    this.entries.clear();
  }
}
