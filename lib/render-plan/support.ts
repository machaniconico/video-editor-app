/**
 * Features of `plan.requires` that `capabilities` does not list. The result is ascending (byte order),
 * free of duplicates and a fresh array. Neither argument is modified, so frozen inputs are fine.
 */
export function checkPlanSupport(
  plan: { readonly requires?: readonly unknown[] },
  capabilities: readonly string[],
): string[] {
  const requires = plan.requires;
  if (!Array.isArray(requires)) return [];
  const available = new Set(capabilities);
  const missing = new Set<string>();
  for (const feature of requires) {
    if (typeof feature === "string" && !available.has(feature)) missing.add(feature);
  }
  return [...missing].sort();
}
