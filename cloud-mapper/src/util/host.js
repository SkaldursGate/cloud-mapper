// Host names out of URLs, shared by every collector.

/** @param {string} url @returns {string} the lower-case host, or '' when it is not a URL */
export function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}
