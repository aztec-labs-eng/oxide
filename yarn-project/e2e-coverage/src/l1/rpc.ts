/** Sends one JSON-RPC request. `deadline` is an epoch time in ms; the request aborts when it passes. */
export async function rpc<T>(url: string, method: string, params: unknown[], deadline?: number): Promise<T> {
  let signal: AbortSignal | undefined;
  if (deadline !== undefined) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`${method}: the flush budget is used up`);
    }
    signal = AbortSignal.timeout(remaining);
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal,
  });
  if (!response.ok) {
    throw new Error(`${method}: HTTP ${response.status}`);
  }
  const body = (await response.json()) as { result?: T; error?: { message: string } };
  if (body.error) {
    throw new Error(`${method}: ${body.error.message}`);
  }
  return body.result as T;
}

/** The number of the latest block. */
export async function blockNumber(url: string, deadline?: number): Promise<number> {
  return Number(await rpc<string>(url, 'eth_blockNumber', [], deadline));
}
