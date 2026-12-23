/**
 * Read an `ANY_USE_*` environment variable with automatic transitional fallback
 * to its legacy `OMNI_USE_*` counterpart.
 *
 * When `env` is supplied:
 * - Non-empty `env[primary]` wins over `env[fallback]`.
 * - Non-empty `env[fallback]` is used when `env[primary]` is unset or blank.
 * - If either key is explicitly defined on `env` (even as `""`), `process.env`
 *   is NOT consulted so callers/tests can explicitly clear an inherited var.
 * - Only when neither key exists on `env` and `fallbackToProcessEnv` is true
 *   does lookup fall through to `process.env` (again preferring `primary`).
 */
export function readEnvWithFallback(
  primary: string,
  fallback: string,
  env?: NodeJS.ProcessEnv,
  fallbackToProcessEnv = false
): string | undefined {
  const pick = (
    source: NodeJS.ProcessEnv | undefined
  ): { defined: boolean; value: string | undefined } => {
    if (source === undefined) return { defined: false, value: undefined };
    const p = source[primary];
    if (p !== undefined && p.trim() !== "") return { defined: true, value: p };
    const f = source[fallback];
    if (f !== undefined && f.trim() !== "") return { defined: true, value: f };
    if (p !== undefined || f !== undefined) return { defined: true, value: undefined };
    return { defined: false, value: undefined };
  };

  const first = pick(env);
  if (first.defined || !fallbackToProcessEnv) return first.value;
  return pick(process.env).value;
}
