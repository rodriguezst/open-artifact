import { OpenArtifactError } from './errors.ts';

/** An explicit browser origin for a server behind a reverse proxy. Unset keeps its local URLs. */
export function publicOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const invalid = (): never => {
    throw new OpenArtifactError('invalid_argument', 'publicOrigin must be an http(s) origin without credentials, a path, query, fragment, wildcard, or placeholder.');
  };
  if (typeof value !== 'string' || !value.trim() || /[{}*]/.test(value)) return invalid();
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return invalid();
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.hostname.includes('*')) return invalid();
  return url.origin;
}
