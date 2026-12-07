/** Keep xterm's preedit and native textarea anchor together when a composition crosses the last cell. */
export function containTerminalIme(mount: HTMLElement): () => void {
  const screen = mount.querySelector<HTMLElement>(".xterm-screen");
  const preedit = screen?.querySelector<HTMLElement>(".composition-view");
  if (!screen || !preedit) return () => {};

  const align = () => {
    if (!preedit.classList.contains("active")) return;
    // Use layout coordinates, not transformed bounds: repeated updates must not oscillate.
    const left = preedit.offsetLeft;
    const shift = Math.max(-left, Math.min(0, screen.clientWidth - left - preedit.offsetWidth));
    screen.style.setProperty("--ime-edge-shift", `${shift}px`);
  };
  // xterm updates its cursor anchor asynchronously as well as during compositionupdate.
  const mutations = new MutationObserver(align);
  mutations.observe(preedit, { attributes: true, childList: true, characterData: true, subtree: true });
  const sizes = new ResizeObserver(align);
  sizes.observe(screen);
  sizes.observe(preedit);
  return () => { mutations.disconnect(); sizes.disconnect(); };
}
