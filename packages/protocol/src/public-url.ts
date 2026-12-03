import { OpenArtifactError } from './errors.ts';

/** The browser origin of a forwarded local port. An unset template keeps loopback URLs. */
export function publicOrigin(template: string | undefined, port: number): string | undefined {
  if (template === undefined) return undefined;
  const invalid = (): never => {
    throw new OpenArtifactError('invalid_argument', 'publicUrlTemplate must be an http(s) origin, optionally containing {port}, without credentials, a path, query, fragment, or wildcard.');
  };
  if (typeof template !== 'string' || !template.trim()) return invalid();
  const text = template.trim().replaceAll('{port}', String(port));
  if (/[{}]/.test(text)) return invalid();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return invalid();
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.hostname.includes('*')) return invalid();
  return url.origin;
}
