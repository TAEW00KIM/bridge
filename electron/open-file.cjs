// Showing and opening a file of this Mac. Used by the app (main.cjs) and bundled into the server, so the rules are the
// same on both ways. getBuiltinModule instead of require: the server bundle is an ES module.

const fs = process.getBuiltinModule("node:fs");
const path = process.getBuiltinModule("node:path");
const { execFile } = process.getBuiltinModule("node:child_process");

/** What macOS runs, installs or follows somewhere else when it is opened, instead of showing it. */
const RUNS = new Set(
  (
    "app command tool terminal term sh bash zsh csh ksh fish py pyw pyc rb pl php jar jnlp scpt scptd applescript workflow action " +
    "shortcut pkg mpkg prefpane saver qlgenerator component bundle plugin kext osax mobileconfig fileloc inetloc webloc url ftploc afploc"
  ).split(" ")
);
const MACH_O = new Set(["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "cafebabf"]);

/** `real`: with links already followed, or a link named like a document would hide a script. */
function runsWhenOpened(real) {
  const ext = path.extname(real).slice(1).toLowerCase();
  if (RUNS.has(ext)) return true;
  const st = fs.statSync(real);
  if (!st.isFile()) return false;
  const head = Buffer.alloc(12);
  const fd = fs.openSync(real, "r");
  try {
    fs.readSync(fd, head, 0, 12, 0);
  } finally {
    fs.closeSync(fd);
  }
  // An alias made in Finder, whatever its name: macOS opens what it points to.
  if (head.toString("latin1") === "book\0\0\0\0mark") return true;
  if (!(st.mode & 0o111)) return false;
  return !ext || head.toString("latin1", 0, 2) === "#!" || MACH_O.has(head.toString("hex", 0, 4));
}

/** The file meant by what the page sent: { path } inside the home folder, or { reason }. */
function homeFile(raw, home) {
  if (typeof raw !== "string" || !raw.trim()) return { reason: "missing" };
  const homeReal = fs.realpathSync.native(home);
  const inside = (p) => p === homeReal || p.startsWith(homeReal + path.sep);
  const text = raw.trim().replace(/^file:\/\//, "");
  let plain = text.split("#")[0].trim();
  try {
    plain = decodeURIComponent(plain);
  } catch {
    // a lone % in the name
  }
  let reason = "missing";
  // As it stands first: "#" and "%20" may be part of a name.
  for (const one of new Set([text, plain])) {
    const full = path.resolve(one.startsWith("~/") ? path.join(homeReal, one.slice(2)) : one);
    try {
      const real = fs.realpathSync.native(full);
      if (inside(real)) return { path: real };
      reason = "outside_home";
    } catch {
      if (!inside(full) && !full.startsWith(home + path.sep)) reason = "outside_home";
    }
  }
  return { reason };
}

const run = (args) =>
  new Promise((resolve) => {
    execFile("/usr/bin/open", args, { timeout: 5000, env: { ...process.env, LC_ALL: "C" } }, (err, _out, stderr) => {
      if (!err) return resolve({ ok: true });
      resolve({ ok: false, reason: /-10814|kLSApplicationNotFoundErr/.test(String(stderr)) ? "no_app" : "failed" });
    });
  });

/** `open` is there for tests, which must not open anything on the Mac they run on. */
async function openDefault(real, open = run) {
  try {
    if (runsWhenOpened(real)) return { ok: false, reason: "runs" };
  } catch {
    return { ok: false, reason: "missing" };
  }
  return open([real]);
}

/** Without a known editor in the default text editor (-t): the default app of a script would run it. */
const openInEditor = (real, app, open = run) => open(app ? ["-a", app, real] : ["-t", real]);

module.exports = { homeFile, openDefault, openInEditor, runsWhenOpened };
