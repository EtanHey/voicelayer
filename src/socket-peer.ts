import { dlopen } from "bun:ffi";

function loadPeerUidReader() {
  try {
    if (process.platform === "darwin") {
      const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
        getpeereid: { args: ["i32", "buffer", "buffer"], returns: "i32" },
      });
      return (fd: number) => {
        const uid = new Uint32Array(1);
        return symbols.getpeereid(fd, uid, new Uint32Array(1)) === 0 ? uid[0] : undefined;
      };
    }
    if (process.platform === "linux") {
      const { symbols } = dlopen("libc.so.6", {
        getsockopt: { args: ["i32", "i32", "i32", "buffer", "buffer"], returns: "i32" },
      });
      return (fd: number) => {
        const credentials = new Uint32Array(3); // struct ucred { pid, uid, gid }
        const size = new Uint32Array([credentials.byteLength]);
        const result = symbols.getsockopt(fd, 1, 17, credentials, size); // SOL_SOCKET, SO_PEERCRED
        return result === 0 && size[0] === credentials.byteLength ? credentials[1] : undefined;
      };
    }
  } catch { /* A missing system function leaves the peer unverified. */ }
  return undefined;
}

const readPeerUid = loadPeerUidReader();
let lastWarning = -Infinity;

export function sameUserSocket(socket: object): boolean {
  try {
    // Bun exposes fd on its socket directly and through _handle for node:net.
    const raw = socket as { fd?: number; _handle?: { fd?: number } };
    const fd = raw.fd ?? raw._handle?.fd;
    if (fd !== undefined && Number.isInteger(fd) && fd >= 0 && fd <= 0x7fffffff) {
      const uid = readPeerUid?.(fd);
      if (uid !== undefined && uid === process.geteuid?.()) return true;
    }
  } catch { /* The descriptor or effective user could not be read. */ }
  const now = performance.now();
  if (now - lastWarning >= 60_000) {
    lastWarning = now;
    console.error("[voicelayer] Could not confirm a same-user socket peer. Retrying.");
  }
  return false;
}
