// Copy button on every highlighted code block. Injected here rather than baked
// into the page, so without JS (or the Clipboard API) there is no dead button.
// Each `<pre>` gets a positioned wrapper: the `<pre>` itself scrolls sideways,
// and a button inside it would scroll away with the code.

const SVG_HEAD =
  '<svg class="nav-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">';
const COPY_ICON = `${SVG_HEAD}<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
const CHECK_ICON = `${SVG_HEAD}<path d="M20 6 9 17l-5-5"/></svg>`;

const ja = document.documentElement.lang === "ja";
const LABEL = ja ? "コードをコピー" : "Copy code";
const DONE = ja ? "コピーしました" : "Copied";
const FAILED = ja ? "コピーできませんでした" : "Copy failed";
const RESET_MS = 2000;

const blocks = document.querySelectorAll<HTMLPreElement>("#content pre.hl");

if (blocks.length > 0 && "clipboard" in navigator) {
  // one polite live region: a focused button's changed label is not announced
  const status = document.createElement("span");
  status.className = "copy-status";
  status.setAttribute("role", "status");
  document.body.append(status);

  const announce = (msg: string): void => {
    status.textContent = msg;
    setTimeout(() => {
      if (status.textContent === msg) {
        status.textContent = "";
      }
    }, RESET_MS);
  };

  for (const pre of blocks) {
    const wrap = document.createElement("div");
    wrap.className = "code-block";
    pre.before(wrap);
    wrap.append(pre);

    const button = document.createElement("button");
    button.type = "button";
    button.className = "copy-button";
    button.setAttribute("aria-label", LABEL);
    button.title = LABEL;
    button.innerHTML = COPY_ICON;
    wrap.append(button);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const copy = async (): Promise<void> => {
      try {
        await navigator.clipboard.writeText((pre.querySelector("code") ?? pre).textContent);
      } catch {
        announce(FAILED);
        return;
      }
      button.innerHTML = CHECK_ICON;
      button.classList.add("copied");
      announce(DONE);
      clearTimeout(timer);
      timer = setTimeout(() => {
        button.innerHTML = COPY_ICON;
        button.classList.remove("copied");
      }, RESET_MS);
    };
    button.addEventListener("click", () => {
      void copy();
    });
  }
}
