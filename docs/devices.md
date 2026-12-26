# Registered devices

Bridge can run commands on the Mac it is installed on. Tailscale tells it whose device is calling, but not which program on that device. A second Mac of the same account may run a bot that reads mail and has a shell, so belonging to the account is not enough: every other device has to be registered once.

## How a device gets in

1. The device opens Bridge's address. Whatever it asks for, it gets `401` and a page with a six-digit number. The page loads nothing else.
2. Bridge's window on the Mac shows the same number and the device's name in the tailnet. The user compares them and clicks Allow.
3. The browser that asked picks up a secret in a cookie. From then on it can do what it could before.

The number is not a password. It only lets the user tell their own browser from another program on the same device. It lasts 5 minutes. Five wrong numbers or a refusal keep the device from asking for 10 minutes. A device gets ten numbers an hour and three at a time.

Settings, Devices lists the devices with their last use. Remove ends the registration, closes every open connection of that device (events, terminal, files) and drops its push subscriptions.

## Who may allow and remove

Only Bridge's own window on the Mac. The server looks up the process at the other end of the connection (`server/caller.ts`) and accepts the processes of the app that started it. Refused are agents and what they start, the terminal inside Bridge, other apps (any program can start a browser and act through it), registered devices, and callers that cannot be identified. A server without its app has no window and takes no such decision. That goes for one started by hand (`BRIDGE_TRUST_LOCAL=1` turns the check off) and for one left over when the app was killed: the app replaces that one when it is opened while nothing runs.

On a Mac without a window the user decides in a terminal instead, with `sudo` ([remote.md](remote.md)). The command leaves a note in a folder only root can write to, and the server accepts nothing else (`server/owner-notes.ts`): agents run as the same user as the server, so a process, an ssh login or a file of that user proves nothing.

## The secret

- 32 random bytes for each browser. The database holds only the SHA-256 hash.
- `HttpOnly`, so scripts cannot read it. Over https it is also `Secure` with the `__Host-` prefix.
- A cookie goes to every port of its host, also to a server an agent started on the Mac. So a secret counts only from the device it was made for, by the stable id Tailscale gives the node. Taken elsewhere it is worth nothing.
- It is never set for a host name that is not this Mac's, never logged and never part of an answer's body.

## The first start after the update

A phone in use must not be locked out while its owner is away from the Mac. At the first start of the version that registers devices, Bridge takes the iOS devices of the same account that existed before that moment, are not expired and were online in the last 30 days. They are registered by themselves, and for 30 days each browser on them (Safari, the Home Screen app, the http and the https address) gets its secret without asking. Macs and all other devices have to be allowed.

What a device runs is what it tells Tailscale itself, so someone with root on a Mac could make it claim to be an iPhone. That is why the claim is read once, for devices that were already there, and tied to the node id. Claiming it later has no effect. A device that made the claim before the update would be let in: look at the list in Settings after updating and remove what is not a phone.

If Tailscale is not up at that start, Bridge looks again for an hour. A new installation keeps nothing.

## When a phone is locked out

Open its page, then allow the number in Bridge on the Mac. Away from the Mac there is no way around this, on purpose.

## What this does not stop

- An agent allowed to run any command on the Mac can change Bridge's database or files.
- An agent that controls the screen can click Allow in Bridge's window.
- On a registered Mac, a program that can read the browser's cookies, or controls that browser, acts as that browser. Do not register a Mac whose agents should stay out.

## The Mac app and other Macs

The app shows the Bridge of another Mac in a window of its own that loads the page that Mac serves (`electron/main.cjs`, rules in `electron/macs.cjs`). Page and server are thus always the same version, and registering is the same as for a phone: the window shows the number, the user allows it on the other Mac.

- The list of Macs is in the settings of this Mac's server, so that a phone can follow it as links. Only `https` addresses under `.ts.net` are kept.
- Before a Mac is asked or opened, its name has to be a device of this tailnet according to `tailscale status`. An invalid certificate ends the attempt, without the key.
- The key lives in a session that is never written to disk. A copy is kept in `mac-keys.json`, sealed with a key from the Keychain (Electron's `safeStorage`), which belongs to the signed app. Without a Keychain nothing is written and the registration ends with the app.
- The window gets a preload of its own: names and states of the Macs and a way to open them. No files, no clipboard, no updater, and no address or key of any Mac.
- Nothing in that window reaches an address of this Mac, neither `127.0.0.1` nor its own name in the tailnet: what comes from the app's processes passes here for the user's window.
- The other Mac cannot tell a person from a program that moves the mouse. So the app's main process asks for Touch ID, or the password where there is none, before it sends an allowed request, a permission mode or a settings change. Refusing, answering a question, writing and stopping need none.
- An agent on this Mac that calls the other Mac directly has the right node id but no key, and is refused.
- A Mac that has the key is asked every 30 seconds how it is while a window of the app is visible. The others are not asked at all.
- A Mac that joined the tailnet with a tag needs `--owner` ([remote.md](remote.md)).

`npx tsx scripts/try-macs.ts` plays all of this with a made-up second Mac.

What it does not stop: a program that may run any command as this user can take over the app itself, for example by starting it with a debugger, and then act as this Mac. An agent that controls the screen can write messages and open a terminal in the other Mac's window. Do not register a Mac whose agents should stay out.
