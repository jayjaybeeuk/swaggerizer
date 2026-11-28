/* Request headers for spec URLs, shared by `serve`, `generate`, `diff` and `pull`. */

type HeaderBag = Record<string, string> | undefined;

/**
 * Merges header bags, later ones winning. Names compare case-insensitively, so
 * `authorization` replaces `Authorization` instead of sending both; the later spelling is kept.
 */
export function mergeHeaders(...bags: HeaderBag[]): Record<string, string> {
  const out: Record<string, string> = {};
  const names = new Map<string, string>();
  for (const bag of bags) {
    for (const [name, value] of Object.entries(bag || {})) {
      const key = name.toLowerCase();
      const previous = names.get(key);
      if (previous !== undefined) delete out[previous];
      names.set(key, name);
      out[name] = value;
    }
  }
  return out;
}

/**
 * Headers for one spec URL: the config's top-level `headers`, then the spec's own `headers`,
 * then the caller's (`-H` on the command line), so command-line flags win over the file.
 */
export function specRequestHeaders(configHeaders: HeaderBag, specHeaders: HeaderBag, callerHeaders: HeaderBag): Record<string, string> {
  return mergeHeaders(configHeaders, specHeaders, callerHeaders);
}
