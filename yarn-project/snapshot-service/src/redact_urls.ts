/** Cuts each URL to its origin. An RPC URL can carry a key in its path, query or user info. */
export function redactUrls(text: string): string {
  return text.replace(/\b(https?|wss?):\/\/[^\s"'`<>]+/g, url => {
    try {
      return new URL(url).origin;
    } catch {
      return '<url>';
    }
  });
}
