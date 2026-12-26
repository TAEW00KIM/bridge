// Who may use the microphone in the app's window. Apart from main.cjs so that it can be tested without Electron.

/**
 * Only Bridge's own page, and only sound. Pages shown inside it (the browser pane, previews of workspace files) get
 * neither microphone nor camera, also when their address is Bridge's own.
 */
function mediaAllowed({ permission, isMainFrame, url, mediaTypes }, serverOrigin, otherMac = false) {
  if (permission !== "media") return !otherMac || FOR_OTHER_MACS.has(permission);
  let page;
  try {
    page = new URL(url);
  } catch {
    return false;
  }
  if (isMainFrame !== true || page.origin !== serverOrigin || page.pathname.startsWith("/api/")) return false;
  return mediaTypes.length > 0 && mediaTypes.every((type) => type === "audio");
}

/** What the page of another Mac may have besides the microphone. Not the clipboard: it holds what was copied here. */
const FOR_OTHER_MACS = new Set(["clipboard-sanitized-write", "notifications", "fullscreen"]);

/** Electron allows everything when nobody answers, so both questions it asks are answered here. */
function guardMedia(session, serverOrigin, askSystem, otherMac = false) {
  session.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) =>
    mediaAllowed({ permission, isMainFrame: details.isMainFrame, url: details.requestingUrl || requestingOrigin, mediaTypes: details.mediaType ? [details.mediaType] : [] }, serverOrigin, otherMac)
  );
  session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    if (!mediaAllowed({ permission, isMainFrame: details.isMainFrame, url: details.requestingUrl, mediaTypes: details.mediaTypes || [] }, serverOrigin, otherMac)) return callback(false);
    if (permission !== "media") return callback(true);
    // The first time, macOS asks the user.
    askSystem().then(callback, () => callback(false));
  });
}

module.exports = { mediaAllowed, guardMedia };
