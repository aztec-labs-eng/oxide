// ESM resolve hook for txe_server.mjs: @aztec/txe's unbundled dest/ files import .json artifacts
// without `with { type: 'json' }` (they are written to be esbuild-bundled), which plain Node
// rejects. Stamp the attribute on any .json resolution that lacks it.
export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context);
  if (result.url?.split('?')[0].endsWith('.json') && !context.importAttributes?.type) {
    return { ...result, importAttributes: { type: 'json' } };
  }
  return result;
}
