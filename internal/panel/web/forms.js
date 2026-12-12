let serial = 0;

export function h(tag, attributes = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key === "class") {
      element.className = value;
    } else if (key.startsWith("on")) {
      element.addEventListener(key.slice(2), value);
    } else if (value === true) {
      element.setAttribute(key, "");
    } else if (value !== false && value != null) {
      element.setAttribute(key, String(value));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child != null && child !== false) element.append(child instanceof Node ? child : String(child));
  }
  return element;
}

export function btn(label, action, style = "", attributes = {}) {
  return h("button", {type: "button", class: style, onclick: action, ...attributes}, label);
}

export function field(label, name, attributes = {}, options = null) {
  const id = "field-" + ++serial;
  const {value, ...rest} = attributes;
  const tag = options ? "select" : (rest.rows ? "textarea" : "input");
  const input = h(tag, {id, name, ...rest});
  if (options) {
    for (const [key, text] of options) input.append(h("option", {value: key}, text));
  }
  input.value = value ?? "";
  return h("div", {class: "field"}, h("label", {for: id}, label), input);
}

export function toggle(label, name, checked, value = "on") {
  return h("label", {class: "toggle"}, h("input", {type: "checkbox", name, checked, value}), label);
}

export function fieldset(label, ...children) {
  return h("fieldset", {}, h("legend", {}, label), h("div", {class: "form-grid"}, children));
}

const modal = document.querySelector("#modal");

export function showDialog(title, content, submit = null, submitLabel = "保存") {
  const error = h("p", {class: "error", role: "alert", hidden: true});
  const form = h("form", {}, h("header", {class: "modal-head"}, h("h2", {}, title)),
    h("div", {class: "modal-body"}, content, error));
  const cancel = btn(submit ? "取消" : "关闭", () => modal.close());
  const save = submit ? h("button", {type: "submit", class: "primary"}, submitLabel) : null;
  form.append(h("footer", {class: "actions modal-footer"}, cancel, save));
  if (submit) form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    error.hidden = true;
    save.disabled = cancel.disabled = true;
    try {
      await submit(new FormData(form));
      if (modal.firstElementChild === form) modal.close();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    } finally {
      save.disabled = cancel.disabled = false;
    }
  });
  modal.replaceChildren(form);
  if (!modal.open) modal.showModal();
}

modal?.addEventListener("close", () => {
  if (!modal.open) modal.replaceChildren();
});

export function table(headers, rows, empty = "暂无数据") {
  if (!rows.length) return h("p", {class: "empty"}, empty);
  return h("div", {class: "scroll-table"}, h("table", {},
    h("thead", {}, h("tr", {}, headers.map(label => h("th", {scope: "col"}, label)))),
    h("tbody", {}, rows)));
}

export function cell(value, className = "") {
  return h("td", {class: className}, value);
}

export function notice(message, error = false) {
  const item = document.querySelector("#notice");
  item.textContent = message;
  item.hidden = false;
  item.className = error ? "error" : "";
  clearTimeout(notice.timer);
  notice.timer = setTimeout(() => { item.hidden = true; }, 4500);
}

export function integer(value, factor = 1) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const n = Math.round(Number(value) * factor);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("请输入有效的非负数字");
  return n;
}
