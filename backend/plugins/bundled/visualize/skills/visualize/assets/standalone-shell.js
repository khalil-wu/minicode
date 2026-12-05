/**
 * Standalone interactive runtime wiring tabs (`[role="tablist"]`) and `.viz-carousel` variant pickers.
 */
(function () {
  "use strict";
  document.querySelectorAll('[role="tablist"]').forEach((tablist) => {
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
    tabs.forEach((tab) => {
      tab.addEventListener("click", () => {
        if (tab.disabled || tab.getAttribute("aria-disabled") === "true") return;
        tabs.forEach((other) => {
          const active = other === tab;
          other.classList.toggle("active", active);
          other.setAttribute("aria-selected", String(active));
          const panelId = other.getAttribute("aria-controls");
          const panel = panelId ? document.getElementById(panelId) : null;
          if (panel) panel.hidden = !active;
        });
      });
    });
  });

  document.querySelectorAll(".viz-carousel").forEach((carousel) => {
    const variants = Array.from(carousel.children).filter((el) => el.hasAttribute("data-variant"));
    if (variants.length <= 1) return;
    let index = Math.max(0, variants.findIndex((el) => !el.hidden));
    const nav = document.createElement("div");
    nav.className = "viz-row";
    nav.style.marginTop = "12px";
    nav.style.justifyContent = "center";
    const prev = document.createElement("button");
    prev.type = "button";
    prev.className = "btn btn-ghost";
    prev.textContent = carousel.getAttribute("data-previous-label") || "Previous";
    const label = document.createElement("span");
    label.className = "text-small text-muted";
    const next = document.createElement("button");
    next.type = "button";
    next.className = "btn btn-ghost";
    next.textContent = carousel.getAttribute("data-next-label") || "Next";
    const update = () => {
      variants.forEach((el, i) => { el.hidden = i !== index; });
      label.textContent = `${index + 1} / ${variants.length} · ${variants[index].getAttribute("data-variant")}`;
    };
    prev.addEventListener("click", () => { index = (index - 1 + variants.length) % variants.length; update(); });
    next.addEventListener("click", () => { index = (index + 1) % variants.length; update(); });
    nav.append(prev, label, next);
    carousel.appendChild(nav);
    update();
  });
})();
