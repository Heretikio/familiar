// Older installs named their environment variables OCIC_*. Familiar reads
// FAMILIAR_*; this copies each OCIC_<NAME> that is set to FAMILIAR_<NAME>
// when the new name is not set, so existing launch configurations (for
// example OCIC_DANGEROUSLY_BYPASS=1 or OCIC_SESSION=pi) keep working. The
// OCIC_* names are deprecated. Import this module first.

export function adoptLegacyEnv(env = process.env) {
  const adopted = [];
  for (const key of Object.keys(env)) {
    if (!key.startsWith("OCIC_")) continue;
    const next = "FAMILIAR_" + key.slice("OCIC_".length);
    if (env[next] === undefined) {
      env[next] = env[key];
      adopted.push(key);
    }
  }
  return adopted;
}

adoptLegacyEnv();
