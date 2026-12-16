// Signing order for Bridge.app. macOS keeps the Desktop folder permission only while the app's signing identity
// stays the same; an ad-hoc build over a certificate build (or back) brings the permission prompt back, and the
// server blocks on it until someone clicks. So when a certificate exists, never fall back to ad-hoc: retry, then
// sign without the Apple timestamp (same identity and designated requirement), and otherwise stop the install.

/** Ordered codesign attempts for an identity id ("-" means ad-hoc only). */
export function codesignAttempts(identityId, retries = 2) {
  if (identityId === "-") return [{ args: ["--force", "--deep", "--sign", "-"], label: "ad-hoc" }];
  const withStamp = { args: ["--force", "--deep", "--sign", identityId], label: "certificate" };
  return [
    ...Array.from({ length: 1 + retries }, () => withStamp),
    { args: ["--force", "--deep", "--timestamp=none", "--sign", identityId], label: "certificate, no timestamp" },
  ];
}

/**
 * Runs the attempts until one succeeds. runCodesign(args) returns the exit status; sleep(ms) waits between
 * timestamped retries. Throws when every attempt fails, so the installed app is left as it is.
 */
export function signWithPlan({ identityId, appPath, runCodesign, sleep = () => {}, log = () => {}, retries = 2 }) {
  const attempts = codesignAttempts(identityId, retries);
  for (let i = 0; i < attempts.length; i++) {
    const a = attempts[i];
    const status = runCodesign([...a.args, appPath]);
    if (status === 0) return { label: a.label, tries: i + 1 };
    log(`codesign failed (${a.label}, try ${i + 1}/${attempts.length}, status ${status})`);
    const next = attempts[i + 1];
    if (next && next.label === a.label) sleep(5000 * (i + 1));
  }
  throw new Error(
    identityId === "-"
      ? "ad-hoc codesign failed"
      : "certificate codesign failed on every try; keeping the installed app (an ad-hoc build would bring back the macOS Desktop permission prompt)"
  );
}
