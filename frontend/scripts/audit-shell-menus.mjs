import assert from "node:assert/strict";

export async function auditShellMenus({ page, capture, checks }) {
  const profile = page.getByRole("button", { name: "打开个人资料菜单", exact: true });
  await profile.click();
  await capture("shell-01-profile-menu");
  const rootMenuBottom = await page.getByRole("menu").evaluate(element => element.getBoundingClientRect().bottom);
  const help = page.getByRole("menuitem", { name: "帮助", exact: true });
  await help.focus();
  await page.keyboard.press("ArrowRight");
  const helpMenu = page.getByRole("menu", { name: "帮助", exact: true });
  await helpMenu.waitFor();
  await helpMenu.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  const helpLabels = await helpMenu.getByRole("menuitem").allTextContents();
  assert.equal(helpLabels[0], "新增内容");
  assert(helpLabels.includes("完整更新日志"));
  assert.deepEqual(helpLabels.slice(-2), ["键盘快捷键", "使用指南"]);
  assert.equal(await helpMenu.getByTestId("whats-new-timeline").locator("[data-changelog-version]").count(), 3);
  assert.equal(await helpMenu.getByRole("separator").count(), 2);
  assert.equal(await helpMenu.getByRole("menuitem").first().evaluate(element => document.activeElement === element), true);
  const submenuBottom = await helpMenu.evaluate(element => element.getBoundingClientRect().bottom);
  assert(Math.abs(submenuBottom - rootMenuBottom) <= 1);
  const helpGeometry = await helpMenu.evaluate(element => {
    const row = element.querySelector('[role="menuitem"]');
    return { padding: getComputedStyle(element).padding, borderWidth: getComputedStyle(element).borderTopWidth,
      blur: getComputedStyle(element).backdropFilter, fontSize: getComputedStyle(row).fontSize,
      rowPadding: getComputedStyle(row).padding,
      transformIsIdentity: new DOMMatrixReadOnly(getComputedStyle(element).transform).isIdentity };
  });
  assert.deepEqual(helpGeometry, { padding: "4px", borderWidth: "0px", blur: "blur(8px)", fontSize: "13px", rowPadding: "8px 10px", transformIsIdentity: true });
  await capture("shell-02-help-submenu");
  await page.keyboard.press("End");
  const guide = helpMenu.getByRole("menuitem", { name: "使用指南", exact: true });
  for (const key of ["ArrowDown", "Tab", "Shift+Tab"]) {
    await page.keyboard.press(key);
    assert.equal(await guide.evaluate(element => document.activeElement === element), true);
  }
  await capture("shell-03-help-last-item-focus");
  await page.keyboard.press("ArrowLeft");
  await helpMenu.waitFor({ state: "hidden" });
  assert.equal(await help.evaluate(element => document.activeElement === element), true);
  await page.keyboard.press("Escape");
  await page.getByRole("menu").waitFor({ state: "hidden" });
  assert.equal(await profile.evaluate(element => document.activeElement === element), true);

  const actions = page.getByRole("button", { name: "聊天操作", exact: true });
  await actions.click();
  const isMac = process.platform === "darwin";
  const formatExpected = (modAlt, modShift) => isMac
    ? (modAlt ? `⌥⌘${modAlt}` : `⇧⌘${modShift}`)
    : (modAlt ? `Ctrl+Alt+${modAlt}` : `Ctrl+Shift+${modShift}`);
  const shortcuts = {};
  for (const [label, expected] of [
    ["重命名", formatExpected("R", null)],
    ["打开侧边聊天", formatExpected("S", null)],
    ["归档", formatExpected(null, "A")],
  ]) {
    const actual = await page.getByRole("menuitem", { name: label, exact: true }).locator(".mc-menu-shortcut").innerText();
    assert.equal(actual, expected);
    shortcuts[label] = actual;
  }
  const pinHint = await page.getByRole("menuitem", { name: /^(固定|取消固定)$/ }).locator(".mc-menu-shortcut").innerText();
  assert.equal(pinHint, formatExpected("P", null));
  shortcuts.pin = pinHint;
  await capture("shell-04-chat-actions-menu");
  const copy = page.getByRole("menuitem", { name: "复制", exact: true });
  await copy.focus();
  await page.keyboard.press("ArrowRight");
  const copyMenu = page.getByRole("menu", { name: "复制", exact: true });
  await copyMenu.waitFor();
  assert.deepEqual(await copyMenu.locator(".mc-menu-content").allTextContents(), ["复制深度链接", "复制会话 ID", "复制为 Markdown", "复制工作目录"]);
  for (const [label, expected] of [
    ["复制深度链接", formatExpected("L", null)],
    ["复制工作目录", formatExpected(null, "C")],
  ]) {
    const actual = await copyMenu.getByRole("menuitem", { name: label, exact: true }).locator(".mc-menu-shortcut").innerText();
    assert.equal(actual, expected);
    shortcuts[label] = actual;
  }
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowUp");
  assert.equal(await copyMenu.getByRole("menuitem").first().evaluate(element => document.activeElement === element), true);
  await capture("shell-05-chat-copy-submenu");
  await page.keyboard.press("ArrowLeft");
  await copyMenu.waitFor({ state: "hidden" });
  assert.equal(await copy.evaluate(element => document.activeElement === element), true);
  await page.keyboard.press("Escape");
  await page.getByRole("menu").waitFor({ state: "hidden" });
  assert.equal(await actions.evaluate(element => document.activeElement === element), true);
  checks.push({ scenario: "Actual profile/Help and chat Copy menus retain Source separators, opaque Help surface, parent-bottom alignment, non-looping focus, trapped Tab and original trigger focus on dismissal", helpGeometry });
  checks.push({ scenario: "All six actual thread menu accelerators display their registered Source bindings", shortcuts });
}
