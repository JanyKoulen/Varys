// Devices found on the network say where they are in answers anyone on the network can send.
// Varys follows a device it knows to a new address only when the answer came from that address
// itself, on the home network or this computer: an answer can then move a device only to the
// computer that sent it, never send Varys, and what it sends the device, somewhere else.

/** Whether an IPv4 address is a private, link-local or loopback one. */
function isHomeAddress(address: string): boolean {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) return false;
  const [a = -1, b = -1] = address.split(".").map(Number);
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

/** Whether Varys may follow a device to `address`, from an answer sent from `from`. */
export function mayFollow(address: string, from: string | undefined): boolean {
  return address === from && isHomeAddress(address);
}
