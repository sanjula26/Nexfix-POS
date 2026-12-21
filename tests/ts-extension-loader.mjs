/**
 * Node's built-in TypeScript stripping does not resolve extensionless Vite
 * imports. This test-only loader mirrors Vite's .ts/.tsx extension lookup.
 */
export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-zA-Z0-9]+$/.test(specifier)) {
    for (const extension of ['.ts', '.tsx', '.js', '.mjs', '.cjs']) {
      try {
        return await nextResolve(specifier + extension, context);
      } catch {
        // Try the next source extension.
      }
    }
    for (const extension of ['/index.ts', '/index.tsx', '/index.js']) {
      try {
        return await nextResolve(specifier + extension, context);
      } catch {
        // Try the next index extension.
      }
    }
  }
  return nextResolve(specifier, context);
}
