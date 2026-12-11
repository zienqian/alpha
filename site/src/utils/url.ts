/**
 * Prefix an internal path with the configured Astro base URL so links work
 * both on GitHub Pages subpaths (/alpha/...) and custom root domains (/...).
 */
export function withBase(path: string): string {
  const base = import.meta.env.BASE_URL.replace(/\/+$/, '');
  const normalized = path.startsWith('/') ? path : `/${path}`;
  if (!base || base === '/') {
    return normalized;
  }
  return normalized === '/' ? `${base}/` : `${base}${normalized}`;
}

export function stripBase(pathname: string): string {
  const base = import.meta.env.BASE_URL.replace(/\/+$/, '');
  if (!base || base === '/') {
    return pathname || '/';
  }
  if (pathname === base) {
    return '/';
  }
  return pathname.startsWith(`${base}/`) ? pathname.slice(base.length) : pathname;
}
