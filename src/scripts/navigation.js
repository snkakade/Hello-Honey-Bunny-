document.documentElement.classList.add("js");
const toggle = document.querySelector(".nav-toggle");
const nav = document.querySelector("#site-nav");
const mobile = matchMedia("(max-width: 980px)");

if (toggle && nav) {
  const links = [...nav.querySelectorAll("a[href]")];
  const lastLink = links.at(-1);
  const isOpen = () => toggle.getAttribute("aria-expanded") === "true";

  function setOpen(open) {
    const changed = open !== isOpen();
    nav.classList.toggle("open", open);
    nav.inert = mobile.matches && !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    document.body.classList.toggle("menu-open", open);
    if (changed) window.dispatchEvent(new CustomEvent("hhb:menu", { detail: { open } }));
  }

  setOpen(false);

  toggle.addEventListener("click", () => {
    const open = !isOpen();
    setOpen(open);
    if (open) {
      nav.scrollTop = 0;
      links[0]?.focus({ preventScroll: true });
    } else {
      toggle.focus({ preventScroll: true });
    }
  });

  nav.addEventListener("click", (event) => {
    if (isOpen() && event.target.closest("a[href]")) setOpen(false);
  });

  document.addEventListener("keydown", (event) => {
    const focused = document.activeElement;
    if (!isOpen() || (focused !== toggle && !nav.contains(focused))) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      toggle.focus({ preventScroll: true });
    } else if (event.key === "Tab" && event.shiftKey && focused === toggle) {
      event.preventDefault();
      lastLink?.focus();
    } else if (event.key === "Tab" && !event.shiftKey && focused === lastLink) {
      event.preventDefault();
      toggle.focus({ preventScroll: true });
    }
  });

  mobile.addEventListener("change", (event) => {
    const focused = document.activeElement;
    setOpen(false);
    if (event.matches && nav.contains(focused)) toggle.focus({ preventScroll: true });
    if (!event.matches && focused === toggle) links[0]?.focus({ preventScroll: true });
  });
}
