/**
 * Converts a path glob to a regular expression. `**` matches any number of path segments, `*` matches inside one
 * segment, and `?` matches one character inside one segment.
 */
export function globToRegExp(glob: string): RegExp {
  let pattern = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '*') {
      if (glob[i + 1] === '*') {
        const slash = glob[i + 2] === '/';
        pattern += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else {
        pattern += '[^/]*';
      }
    } else if (char === '?') {
      pattern += '[^/]';
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`);
}

/** A matcher that accepts a path when it matches one of `include` and none of `exclude`. */
export function pathMatcher(include: readonly string[], exclude: readonly string[] = []): (path: string) => boolean {
  const inc = include.map(globToRegExp);
  const exc = exclude.map(globToRegExp);
  return path => inc.some(r => r.test(path)) && !exc.some(r => r.test(path));
}
