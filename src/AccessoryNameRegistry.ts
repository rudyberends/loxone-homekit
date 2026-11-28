/**
 * Strips a Loxone name down to what HAP accepts on a `Name`/`ConfiguredName`
 * characteristic: parentheses are unwrapped (keeping their content) and any
 * character that isn't a letter, number, space or apostrophe is removed, so the
 * result starts and ends with a letter/number. May return '' for an all-symbol
 * input — callers should fall back to a default.
 */
export function sanitizeName(value: string): string {
  return value
    .replace(/\((.*?)\)/g, '$1')
    .replace(/[^\p{L}\p{N}\s']/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Keeps HomeKit accessory names clean, unique, and stable across the session: a
 * given control UUID keeps its generated name while its Loxone name stays the same,
 * and collisions get a numeric suffix. A control renamed in Loxone Config gets a
 * new name (its old one is free again).
 */
export class AccessoryNameRegistry {
  private readonly usedNames = new Set<string>();
  /** Per control UUID: the name it was given, and the base it was made from. */
  private readonly accessoryNameMap = new Map<string, { base: string; name: string }>();

  generate(room: string, base: string, uuid?: string, isSubItem = false, prefixRoom = true): string {
    const cleanRoom = this.clean(room || 'Unknown');
    const cleanBase = this.clean(base || 'Unnamed');

    // Own-bridge rooms: the HomeKit room already gives the context, so don't add a
    // room prefix — and strip one baked into the Loxone name ("Woonkamer Spots" → "Spots").
    if (!prefixRoom) {
      const lead = cleanRoom.toLowerCase() + ' ';
      return cleanBase.toLowerCase().startsWith(lead)
        ? cleanBase.slice(cleanRoom.length).trim() || cleanBase
        : cleanBase;
    }

    const alreadyPrefixed =
      cleanBase.toLowerCase().startsWith(cleanRoom.toLowerCase()) ||
      cleanBase.toLowerCase().startsWith(cleanRoom.toLowerCase() + ' ');

    const baseName = alreadyPrefixed
      ? cleanBase
      : `${cleanRoom} ${cleanBase}`;

    if (isSubItem) {
      return baseName;
    }

    const known = uuid ? this.accessoryNameMap.get(uuid) : undefined;
    if (known && known.base === baseName) {
      return known.name;
    }
    if (known) {
      this.usedNames.delete(known.name); // renamed: its old name is free again
    }

    let finalName = baseName;
    let counter = 1;

    while (this.usedNames.has(finalName)) {
      finalName = `${baseName} ${counter++}`;
    }

    this.usedNames.add(finalName);

    if (uuid) {
      this.accessoryNameMap.set(uuid, { base: baseName, name: finalName });
    }

    return finalName;
  }

  private clean(value: string): string {
    return sanitizeName(value);
  }
}
