export interface GrnUnitIdentifier {
  imei?: string;
  serial?: string;
}

export interface GrnUnitTracking {
  trackImei: boolean;
  trackSerial: boolean;
}

/** Format tracked unit identifiers as one newline-delimited row per physical unit. */
export function serializeGrnUnitIdentifiers(
  units: readonly GrnUnitIdentifier[] | null | undefined,
): string {
  return (units || [])
    .map(unit => [unit.imei, unit.serial].filter(Boolean).join(','))
    .join('\n');
}

/** Parse the GRN textarea while preserving commas inside the serial field. */
export function parseGrnUnitIdentifiers(
  text: string,
  tracking: GrnUnitTracking,
): GrnUnitIdentifier[] {
  if (!tracking.trackImei && !tracking.trackSerial) return [];
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const parts = line.split(',').map(part => part.trim());
      if (tracking.trackImei && tracking.trackSerial) {
        return { imei: parts[0] || '', serial: parts.slice(1).join(',').trim() };
      }
      if (tracking.trackImei) return { imei: parts[0] || '' };
      // Serial-only values have no IMEI separator; preserve the entire line.
      return { serial: line };
    });
}
