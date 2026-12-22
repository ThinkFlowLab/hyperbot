export type CapabilityRef = { kind: "mcp" | "skill"; id: string };

function key({ kind, id }: CapabilityRef) {
  if ((kind !== "mcp" && kind !== "skill") || !id.trim()) throw new Error("Invalid capability reference");
  return kind + ":" + id;
}

/** Profile construction only. Resolve each member against its current provider configuration. */
export class CapabilityPacks {
  private entries = new Set<string>();
  private packs = new Map<string, Set<string>>();
  private bots = new Map<string, Set<string>>();

  constructor(catalog: readonly CapabilityRef[]) { this.sync(catalog); }

  sync(catalog: readonly CapabilityRef[]) {
    const next = new Set(catalog.map(key));
    if (next.size !== catalog.length) throw new Error("Duplicate capability reference");
    this.entries = next;
    for (const [name, members] of this.packs) {
      for (const id of members) if (!next.has(id)) members.delete(id);
      if (!members.size) this.remove(name);
    }
  }

  define(name: string, entries: readonly CapabilityRef[]) {
    const members = new Set(entries.map(key));
    if (!name.trim() || !members.size || [...members].some(id => !this.entries.has(id))) {
      throw new Error("Unknown or empty capability pack");
    }
    this.packs.set(name, members);
  }

  remove(name: string) {
    this.packs.delete(name);
    for (const botId of this.bots.keys()) this.detach(botId, name);
  }

  attach(botId: string, name: string) {
    if (!botId.trim() || !this.packs.has(name)) throw new Error("Invalid Bot or pack");
    const names = this.bots.get(botId) ?? new Set<string>();
    this.bots.set(botId, names.add(name));
  }

  detach(botId: string, name: string) {
    const names = this.bots.get(botId);
    names?.delete(name);
    if (!names?.size) this.bots.delete(botId);
  }

  select<T extends { grants: readonly { botId: string }[] }>(ref: CapabilityRef, entry: T) {
    const id = key(ref);
    const grants = entry.grants.filter(g =>
      [...this.bots.get(g.botId) ?? []].some(name => this.packs.get(name)?.has(id)));
    return grants.length ? { ...entry, grants: grants as T["grants"][number][] } : undefined;
  }
}
