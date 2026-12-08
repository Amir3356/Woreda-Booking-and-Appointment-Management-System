import { useSyncExternalStore } from "react";

// Whether the dashboard sidebar is open as a drawer on small screens (below 1024 px, where it is
// otherwise hidden). The header's menu button opens it; the sidebar closes it after navigating.
let open = false;
const listeners = new Set();
const emit = () => listeners.forEach((fn) => fn());

export const mobileNav = {
  open() { open = true; emit(); },
  close() { if (open) { open = false; emit(); } },
  toggle() { open = !open; emit(); },
};

export function useMobileNavOpen() {
  return useSyncExternalStore(
    (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    () => open,
    () => false,
  );
}
