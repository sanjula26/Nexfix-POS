/** Only a local Admin session should enqueue the legacy full-shop snapshot. */
export function canScheduleCloudSnapshot(role: string | null | undefined): boolean {
  return role === 'admin';
}
