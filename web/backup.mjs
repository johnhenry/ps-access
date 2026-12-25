// Backup files, and the "back up before the first write" rule. Pure, I/O-free, shared by the CLI
// (which backs up before every write) and the web configurator (which offers a backup before the
// first write to a controller in a page session).
import { ACCESS_CONTROLLER } from "./device-descriptor.mjs";
import { parseProfile } from "./access-protocol.mjs";

const hex = (bytes) => Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("");
const id = (n) => n.toString(16).padStart(4, "0");

// Backup file text for the raw profiles of one controller, slot 1 first. Each entry has the exact
// bytes (what `ps-access restore` writes back) and a decoded copy (what the web Library imports).
export function backupText(raws, savedAt = new Date(), device = ACCESS_CONTROLLER) {
  return JSON.stringify({
    device: device.name,
    vidpid: `${id(device.vendorId)}:${id(device.productId)}`,
    savedAt: savedAt.toISOString(),
    profiles: raws.map((raw, i) => ({ slot: i + 1, rawHex: hex(raw), decoded: parseProfile(raw, device) })),
  }, (k, v) => (k === "_raw" ? undefined : v), 2);
}

export function backupFileName(controllerName, savedAt = new Date()) {
  const base = String(controllerName || "controller").replace(/[^\w.-]+/g, "_");
  return `ps-access-backup-${base}-${savedAt.toISOString().replace(/[:.]/g, "-")}.json`;
}

// Returns beforeWrite(device, name) -> Promise<boolean>: may this write go ahead?
//
//   ask(device)               -> "backup" | "skip" | "cancel"
//   readAll(device)           -> the raw profiles as they are on the controller now
//   download(filename, text)  -> hand the file to the user
//
// The question is asked until it is answered with a backup or a skip, then not again for that
// device object, so once per connection per page load. If the backup can't be read this rejects,
// and the caller must not write.
export function createBackupGuard({ ask, readAll, download, now = () => new Date() }) {
  const settled = new WeakSet();
  return async function beforeWrite(device, name) {
    if (settled.has(device)) return true;
    const choice = await ask(device);
    if (choice !== "backup" && choice !== "skip") return false;
    if (choice === "backup") {
      const raws = await readAll(device);
      const at = now();
      download(backupFileName(name, at), backupText(raws, at));
    }
    settled.add(device);
    return true;
  };
}
