let controller;

export function scrollToSection(section) {
  if (controller) {
    controller.resize();
    controller.scrollTo(section, { duration: .6, easing: progress => 1 - (1 - progress) ** 3 });
  } else {
    section.scrollIntoView({ block: "start" });
  }
}

export function attachPageScroll(lenis) {
  controller = lenis;
  const stopOnHistory = () => {
    if (lenis?.isScrolling !== "smooth" || lenis.isStopped) return;
    lenis.stop();
    lenis.start();
  };
  window.addEventListener("popstate", stopOnHistory);
  document.addEventListener("click", followAnchor);
  return () => {
    window.removeEventListener("popstate", stopOnHistory);
    document.removeEventListener("click", followAnchor);
    controller = undefined;
  };
}

function followAnchor(event) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target.closest?.("a[href]");
  if (!link || (link.target && link.target !== "_self") || link.hasAttribute("download")) return;

  const url = new URL(link.href);
  if (!url.hash || url.origin !== location.origin || url.pathname !== location.pathname || url.search !== location.search) return;

  let id;
  try { id = decodeURIComponent(url.hash.slice(1)); }
  catch { return; }
  const section = document.getElementById(id);
  if (!section) return;

  event.preventDefault();
  if (url.hash !== location.hash) history.pushState(history.state, "", url.hash);
  if (section.tabIndex < 0 && !section.hasAttribute("tabindex")) section.tabIndex = -1;
  section.focus({ preventScroll: true });
  scrollToSection(section);
}
