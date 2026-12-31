// Runs inside the sandbox of an HTML reply, before the page's own scripts. It is loaded as text.
// It tells the app only what the user did: scripts cannot make a trusted event, and the token
// that marks its messages is gone from the document before the page's scripts start.
(() => {
  const token = "TOKEN", app = parent, send = app.postMessage.bind(app), later = setTimeout.bind(null);
  document.currentScript.remove();
  const tell = message => send({ token, ...message }, "*");
  const pressed = button => button.getAttribute("aria-pressed") === "true";
  const xlink = "http://www.w3.org/1999/xlink";

  const nodesOf = event => event.composedPath().filter(node => node instanceof Element);
  const linkIn = path => path.find(node => /^(a|area)$/i.test(node.localName) &&
    (node.hasAttribute("href") || node.hasAttributeNS(xlink, "href")));
  const hrefOf = link => (link.getAttribute("href") ?? link.getAttributeNS(xlink, "href")).trim();

  function follow(event, link) {
    const href = hrefOf(link), outside = event.metaKey;
    // The sandbox drops new windows, so the frame stays put while the page's own handlers run.
    const target = link.getAttribute("target");
    link.setAttribute("target", "_blank");
    later(() => {
      if (target === null) link.removeAttribute("target"); else link.setAttribute("target", target);
      if (event.defaultPrevented) return;
      if (href[0] !== "#") return tell({ href, outside });
      let id = href.slice(1);
      try { id = decodeURIComponent(id); } catch {}
      const part = document.getElementById(id) ?? document.getElementsByName(id)[0];
      if (part) part.scrollIntoView(); else if (!id || id.toLowerCase() === "top") scrollTo(0, 0);
    });
  }

  addEventListener("click", event => {
    if (!event.isTrusted) return;
    const path = nodesOf(event), link = linkIn(path);
    if (link) return follow(event, link);
    const button = path.find(node => node.matches("button[data-d][data-o]"));
    // After the page's own handler, which marks the choice.
    if (button) {
      const { d: id, o: option } = button.dataset;
      later(() => { if (button.hasAttribute("aria-pressed")) tell({ answer: { id, option, pressed: pressed(button) } }); });
    }
  }, true);

  // Set once the app says that it has a menu of its own for links.
  let menus = false;
  addEventListener("contextmenu", event => {
    const link = menus && event.isTrusted && linkIn(nodesOf(event));
    if (!link || !/^https?:\/\//i.test(hrefOf(link))) return;
    event.preventDefault();
    tell({ menu: { href: hrefOf(link), x: event.clientX, y: event.clientY } });
  }, true);

  // The app's shortcuts also work while the page has the focus.
  addEventListener("keydown", event => {
    if (!event.isTrusted || !(event.metaKey || event.ctrlKey || event.altKey || /^(Escape|F\d+)$/.test(event.key))) return;
    if (/^Key[FG]$/.test(event.code) && !event.altKey) event.preventDefault();
    const { key, code, metaKey, ctrlKey, altKey, shiftKey, repeat } = event;
    tell({ key: { key, code, metaKey, ctrlKey, altKey, shiftKey, repeat } });
  }, true);

  /** Marks the answers in the chat's draft by using the page's own buttons. */
  function mark(answers) {
    const groups = new Map();
    for (const button of document.querySelectorAll("button[data-d][data-o]"))
      groups.set(button.dataset.d, [...(groups.get(button.dataset.d) ?? []), button]);
    for (const [id, buttons] of groups) {
      const wanted = buttons.find(button => button.dataset.o === answers[id]);
      const on = buttons.find(pressed);
      if (wanted ? !pressed(wanted) : on) (wanted ?? on).click();
    }
    // The answers are in the draft, so there is nothing to copy.
    style.textContent = colors + "#reply { display: none !important; }";
  }

  const LIMIT = 5000, colors = "::highlight(gm-find) { background: #fde68a; color: #111; } ::highlight(gm-find-now) { background: #f59e0b; color: #111; }";
  const style = document.createElement("style");
  let ranges = [], current = 0;

  /** Every match in the text the reader can see or unfold, also across bold or linked words. */
  function search(query) {
    if (!query.trim()) return { found: [], more: false };
    const parts = [];
    let text = "", last;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType !== 3) {
        if (node.localName === "br") text += "\n";
        continue;
      }
      const holder = node.parentElement;
      if (holder.closest("script, style, noscript, textarea, select")) continue;
      if (holder.checkVisibility && !holder.checkVisibility() && !holder.closest("details:not([open])")) continue;
      let block = holder;
      while (block !== document.body && /^(inline|contents)/.test(getComputedStyle(block).display)) block = block.parentElement;
      if (block !== last) text += "\0";
      last = block;
      parts.push({ node, start: text.length });
      text += node.data;
    }
    const pattern = new RegExp(query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"), "gi");
    const found = [];
    let part = 0;
    for (const match of text.matchAll(pattern)) {
      if (found.length === LIMIT) return { found, more: true };
      const range = document.createRange(), end = match.index + match[0].length;
      while (parts[part + 1]?.start <= match.index) part++;
      let tail = part;
      while (parts[tail + 1]?.start < end) tail++;
      range.setStart(parts[part].node, match.index - parts[part].start);
      range.setEnd(parts[tail].node, Math.min(end - parts[tail].start, parts[tail].node.length));
      found.push(range);
    }
    return { found, more: false };
  }

  function show(range) {
    const holder = range.startContainer.parentElement;
    for (let fold = holder.closest("details:not([open])"); fold; fold = fold.parentElement.closest("details:not([open])")) fold.open = true;
    holder.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    const box = range.getBoundingClientRect();
    if (box.top < 0 || box.bottom > innerHeight) scrollBy({ top: box.top - innerHeight / 2, behavior: "instant" });
  }

  let more = false;
  function find({ query, step }) {
    if (step && ranges.length) current = (current + step + ranges.length) % ranges.length;
    else {
      ({ found: ranges, more } = search(query));
      current = Math.max(0, ranges.findIndex(range => range.getBoundingClientRect().bottom > 0));
    }
    const now = ranges[current];
    if (globalThis.CSS?.highlights) {
      CSS.highlights.set("gm-find", new Highlight(...ranges));
      const top = new Highlight(...(now ? [now] : []));
      top.priority = 1;
      CSS.highlights.set("gm-find-now", top);
    } else {
      getSelection().removeAllRanges();
      if (now) getSelection().addRange(now);
    }
    if (now) show(now);
    tell({ found: { index: now ? current + 1 : 0, total: ranges.length, more } });
  }

  addEventListener("message", event => {
    if (!event.isTrusted || event.source !== app) return;
    // The page's own scripts see only its buttons change, not what the app says.
    event.stopImmediatePropagation();
    if (event.data?.answers) mark(event.data.answers);
    if (event.data?.find) find(event.data.find);
    if (event.data?.menus) menus = true;
  }, true);

  addEventListener("load", () => {
    style.textContent = colors;
    document.head.append(style);
    tell({ ready: true });
  });
})();
