"use strict";

const renderMarkdown = (() => {
  const md = window.markdownit({ html: false, linkify: true });
  // Template guidance stays hidden in prose, but is preserved inside code samples.
  md.inline.ruler.before("html_inline", "template_comment", (state, silent) => {
    if (!state.src.startsWith("<!--", state.pos)) return false;
    const end = state.src.indexOf("-->", state.pos + 4);
    if (end < 0 || end + 3 > state.posMax) return false;
    state.pos = end + 3;
    return true;
  });

  // Keep the console's article headings below its section headings.
  md.renderer.rules.heading_open = (tokens, i) => {
    const level = Number(tokens[i].tag.slice(1));
    return "<h" + Math.min(6, level + 2) + ">";
  };
  md.renderer.rules.heading_close = (tokens, i) =>
    "</h" + Math.min(6, Number(tokens[i].tag.slice(1)) + 2) + ">\n";

  md.renderer.rules.table_open = () => '<div class="md-table"><table>\n';
  md.renderer.rules.table_close = () => '</table></div>\n';
  for (const tag of ["th", "td"]) {
    md.renderer.rules[tag+"_open"] = (tokens, i) => {
      const style = tokens[i].attrGet("style");
      const alignment = {"text-align:center":"md-center", "text-align:right":"md-right"}[style];
      return alignment ? '<'+tag+' class="'+alignment+'">' : "<"+tag+">";
    };
  }
  md.renderer.rules.link_open = (tokens, i, options, env, renderer) => {
    const token = tokens[i];
    const href = token.attrGet("href");
    if (env.base && !/^[a-z][a-z\d+.-]*:/i.test(href) && !href.startsWith("#")) {
      try {
        token.attrSet("href", new URL(href, env.base).href);
      } catch {
        token.attrSet("href", "#");
      }
    }
    token.attrSet("target", "_blank");
    token.attrSet("rel", "noopener noreferrer");
    return renderer.renderToken(tokens, i, options);
  };
  md.renderer.rules.image = (tokens, i, options, env, renderer) =>
    md.utils.escapeHtml(renderer.renderInlineAsText(tokens[i].children, options, env));

  return (source, base) => {
    const article = document.createElement("div");
    article.className = "markdown-body";
    article.innerHTML = md.render(source, {base});
    for (const item of article.querySelectorAll("li")) {
      const line = item.firstElementChild?.tagName === "P" ? item.firstElementChild : item;
      const text = line.firstChild;
      if (text?.nodeType !== Node.TEXT_NODE) continue;
      const match = /^\[([ xX])\]\s+/.exec(text.data);
      if (!match) continue;
      const check = document.createElement("input");
      check.type = "checkbox";
      check.disabled = true;
      check.checked = match[1].toLowerCase() === "x";
      text.deleteData(0, match[0].length);
      check.setAttribute("aria-label", line.textContent.trim());
      line.prepend(check);
      item.classList.add("md-task");
    }
    return article;
  };
})();
