/**
 * A bind mount for `docker run`. Unlike `-v`, `--mount` fails when the source
 * is missing instead of creating it as a root-owned folder. The source is
 * quoted, because Docker parses the option as CSV and paths can hold commas.
 */
export function bindMount(source: string, target: string, access: 'readonly' | 'writable'): string[] {
  const mount = `type=bind,"source=${source.replace(/"/g, '""')}",target=${target}`;
  return ['--mount', access === 'readonly' ? `${mount},readonly` : mount];
}
