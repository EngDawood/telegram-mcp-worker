import { webcrypto } from "node:crypto";

// Worker code relies on the global `crypto`, which Node 18 does not expose.
if (!globalThis.crypto) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto });
}
