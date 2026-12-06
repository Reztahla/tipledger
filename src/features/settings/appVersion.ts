import { edmontonFormat } from '../../domain/edmontonTime';

export type BuildInfo = {
  commit: string;
  builtAt: string;
};

export const buildInfo: BuildInfo = { commit: __APP_VERSION__, builtAt: __APP_BUILT_AT__ };

/** "Version abc1234 · Built Sep 28, 2026", with the build date in Edmonton. */
export function versionLabel({ commit, builtAt }: BuildInfo = buildInfo): string {
  const built = new Date(builtAt);
  if (Number.isNaN(built.getTime())) {
    return `Version ${commit}`;
  }
  const date = edmontonFormat({
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(built);
  return `Version ${commit} · Built ${date}`;
}
