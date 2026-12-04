import { test, expect, type Page } from "@playwright/test";

type MenuItem = { label: string; enabled: boolean; checked?: boolean; action?: number; children?: MenuItem[] };
type ToolsMenu = { request: number; items: MenuItem[]; x: number; y: number };
const ball = (page: Page) => page.getByRole("button", { name: /^(Remote desktop tools|远程桌面工具)$/ });
const panel = (page: Page) => page.locator(".remote-desktop-tools-panel:not(.remote-desktop-tools-submenu)");
const submenu = (page: Page) => page.locator(".remote-desktop-tools-submenu");
test.use({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chromium" });

const latestRegions = (page: Page) => page.evaluate(() => (window as any).fixture.calls
  .filter((call: any) => call.command === "desktop_viewer_tools_regions").at(-1)?.args);

async function openWebTools(page: Page) {
  if (await panel(page).isVisible()) await ball(page).click();
  await ball(page).click();
  await expect(panel(page)).toBeVisible();
}

async function findWebTool(page: Page, label: string) {
  const menus = panel(page).or(submenu(page));
  const named = menus.getByRole("menuitem", { name: label, exact: true })
    .or(menus.getByRole("menuitemcheckbox", { name: label, exact: true }))
    .or(menus.getByText(label, { exact: true }).and(menus.locator(".remote-desktop-tools-hint")));
  if (await named.count()) return named.first();
  const submenus = await panel(page).locator('button[aria-haspopup="menu"]:not(:disabled)').allTextContents();
  for (const group of submenus) {
    await panel(page).getByRole("menuitem", { name: group.trim(), exact: true }).click();
    if (await named.count()) return named.first();
  }
}

async function openTools(page: Page): Promise<ToolsMenu> {
  await page.evaluate(() => { (window as any).fixture.menu = null; });
  await ball(page).click();
  await page.waitForFunction(() => (window as any).fixture.menu !== null);
  return page.evaluate(() => (window as any).fixture.menu);
}

function findTool(menu: ToolsMenu, label: string) {
  return menu.items.flatMap(item => [item, ...(item.children ?? [])]).find(item => item.label === label);
}

async function getTool(page: Page, label: string) {
  await openWebTools(page);
  const item = await findWebTool(page, label);
  const result = item && {
    enabled: await item.evaluate(node => node instanceof HTMLButtonElement && !node.disabled),
    checked: (await item.getAttribute("aria-checked")) === null ? undefined : await item.getAttribute("aria-checked") === "true",
  };
  await ball(page).click();
  return result;
}

async function selectTool(page: Page, label: string) {
  await openWebTools(page);
  const item = await findWebTool(page, label);
  expect(item, `Web viewers should have the ${label} action`).toBeDefined();
  await item!.click();
  await expect(panel(page)).toBeHidden();
}

async function useSystemMenu(page: Page) {
  await page.addInitScript(() => Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (X11; Linux x86_64) Chromium" }));
}

test("busy prompts once, cancellation preserves the session, and confirmation reconnects", async ({ page }) => {
  await page.goto(viewer + "?language=zh-CN");
  expect(await getTool(page, "停止操作")).toMatchObject({ enabled: true });
  await page.evaluate(() => (window as any).fixture.emit({ phase: "occupied", takeover_session: "existing-session" }));
  await expect.poll(() => page.evaluate(() => (window as any).fixture.takeoverDialogs)).toBe(1);
  await expect(page.getByRole("alert")).toContainText("正在被其他会话控制");
  await page.evaluate(() => (window as any).fixture.emit({ phase: "occupied", takeover_session: "existing-session" }));
  expect(await page.evaluate(() => (window as any).fixture.takeoverDialogs)).toBe(1);
  await page.evaluate(() => (window as any).fixture.takeoverAnswers.push(true));
  await page.getByRole("button", { name: "强制接管", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).fixture.takeoverDialogs)).toBe(2);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("old hosts and displaced viewers show actionable messages without automatic takeover", async ({ page }) => {
  await page.goto(viewer + "?language=zh-CN");
  expect(await getTool(page, "停止操作")).toMatchObject({ enabled: true });
  await page.evaluate(() => (window as any).fixture.emit({ phase: "occupied" }));
  await expect(page.getByText("请关闭原会话，或更新被控端以启用强制接管。")).toBeVisible();
  expect(await page.evaluate(() => (window as any).fixture.takeoverDialogs)).toBe(0);
  await page.evaluate(() => (window as any).fixture.emit({ phase: "taken_over" }));
  await expect(page.getByRole("alert")).toContainText("会话已被其他控制端接管");
  await expect(page.getByRole("button", { name: "重新连接", exact: true })).toBeVisible();
});

const viewer = "http://127.0.0.1:1429/tests/remote-desktop.html";

test("the fullscreen ball moves on both axes and its center ratio survives resize and reload", async ({ page }) => {
  await page.goto(viewer);
  await selectTool(page, "Fullscreen");
  await expect(page.locator("header")).toBeHidden();
  const before = (await ball(page).boundingBox())!;
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
  await page.mouse.down();
  await page.mouse.move(820, 660, { steps: 6 });
  await page.mouse.up();
  const after = (await ball(page).boundingBox())!;
  await expect(ball(page).locator("svg.lucide-sliders-horizontal")).toBeVisible();
  expect(after.x).toBeGreaterThan(before.x + 650);
  expect(after.y).toBeGreaterThan(before.y + 90);
  expect(await page.evaluate(() => (window as any).fixture.menu)).toBeNull();
  await expect(panel(page)).toBeHidden();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("test-viewer-tools-position") || "null"))).toEqual({ x: expect.any(Number), y: expect.any(Number) });
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("test-viewer-tools-position")!));
  const writes = await page.evaluate(() => (window as any).fixture.calls.filter((call: any) =>
    call.command === "desktop_viewer_tools_position" && call.args?.position).map((call: any) => call.args.position));
  expect(writes).toEqual([saved]);
  await page.setViewportSize({ width: 640, height: 400 });
  await expect(ball(page)).toBeInViewport();
  const resized = (await ball(page).boundingBox())!;
  expect(resized.x + resized.width / 2).toBeCloseTo(saved.x * 640, 0);
  expect(resized.y + resized.height / 2).toBeCloseTo(saved.y * 400, 0);
  await expect.poll(async () => (await latestRegions(page))?.ball).toEqual({
    left: resized.x / 640, top: resized.y / 400,
    right: (resized.x + resized.width) / 640, bottom: (resized.y + resized.height) / 400,
  });
  await page.reload();
  await selectTool(page, "Fullscreen");
  await expect.poll(async () => (await ball(page).boundingBox())?.x).toBeCloseTo(resized.x, 0);
  await expect.poll(async () => (await ball(page).boundingBox())?.y).toBeCloseTo(resized.y, 0);
  await ball(page).focus();
  await page.keyboard.press("Enter");
  await expect(panel(page)).toBeVisible();
});

test("the fullscreen Web ball paints both video cutouts until the new bounds are applied", async ({ page }) => {
  await page.goto(viewer);
  await expect(page.getByRole("status")).toHaveText("Connected (P2P)");
  await selectTool(page, "Fullscreen");
  await expect.poll(() => latestRegions(page)).toMatchObject({ ball: { left: expect.any(Number) } });
  const paint = page.locator(".remote-desktop-tools-paint");
  await expect(paint).toHaveCount(0);
  const initial = (await ball(page).boundingBox())!;
  await page.evaluate(() => { (window as any).fixture.holdRegionAck = true; });
  await page.mouse.move(initial.x + initial.width / 2, initial.y + initial.height / 2);
  await page.mouse.down();
  await page.mouse.move(420, 470);
  await page.waitForFunction(() => Boolean((window as any).fixture.releaseRegionAck));
  await expect(paint).toHaveCount(2);
  const moved = (await ball(page).boundingBox())!;
  const previous = (await paint.first().boundingBox())!;
  const pending = (await paint.last().boundingBox())!;
  expect(previous.x).toBeCloseTo(initial.x, 0);
  expect(previous.y).toBeCloseTo(initial.y, 0);
  expect(pending.x).toBeCloseTo(moved.x, 0);
  expect(pending.y).toBeCloseTo(moved.y, 0);
  await page.mouse.up();
  await page.evaluate(() => {
    const fixture = (window as any).fixture;
    fixture.holdRegionAck = false;
    fixture.releaseRegionAck();
  });
  await expect(paint).toHaveCount(0);
  await expect(panel(page)).toBeHidden();
});

test("the native ball opens the same tools menu at the pointer", async ({ page }) => {
  await useSystemMenu(page);
  await page.goto(viewer);
  await expect(page.getByRole("status")).toHaveText("Connected (P2P)");
  await page.evaluate(() => {
    const fixture = (window as any).fixture;
    fixture.fullscreen(true);
    fixture.openNativeTools();
  });
  await page.waitForFunction(() => (window as any).fixture.menu !== null);
  const menu: ToolsMenu = await page.evaluate(() => (window as any).fixture.menu);
  expect(menu.x).toBeUndefined();
  expect(menu.y).toBeUndefined();
  expect(findTool(menu, "Stop control")).toMatchObject({ enabled: true });
});

test("obsolete or repeated menu selections do not send remote commands", async ({ page }) => {
  await useSystemMenu(page);
  await page.goto(viewer);
  const first = await openTools(page);
  const second = await openTools(page);
  const firstAction = findTool(first, "Stop control")!.action!;
  const secondAction = findTool(second, "Stop control")!.action!;
  const args = await page.evaluate(({ first, second, firstAction, secondAction }) => {
    const f = (window as any).fixture;
    f.selectTool(first.request, firstAction);
    f.selectTool(second.request, secondAction);
    f.selectTool(second.request, secondAction);
    return f.calls.filter((call: any) => call.command === "desktop_viewer_control").map((call: any) => call.args);
  }, { first, second, firstAction, secondAction });
  expect(args).toEqual([{ inputEnabled: false }]);
});

test("the titlebar panel and its flyout occupy separate video cutouts", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await page.goto(viewer + "?language=zh-CN");
  await openWebTools(page);
  const popup = (await panel(page).boundingBox())!, anchor = (await ball(page).boundingBox())!;
  expect(popup.x + popup.width).toBeCloseTo(anchor.x + anchor.width, 0);
  expect(popup.y).toBeGreaterThanOrEqual(42);
  expect(popup.y + popup.height).toBeLessThan(400);
  await expect.poll(() => latestRegions(page)).toMatchObject({
    ball: null,
    panel: { left: popup.x / 640, top: popup.y / 400 },
  });
  const display = panel(page).getByRole("menuitem", { name: "显示器" });
  await expect(display).toBeVisible();
  await display.hover();
  await expect(display).toHaveAttribute("aria-expanded", "true");
  await expect(submenu(page).getByRole("menuitemcheckbox", { name: /Main/ })).toHaveAttribute("aria-checked", "true");
  await expect(display).not.toHaveAttribute("title", /.+/);
  await expect(panel(page).getByRole("menuitemcheckbox", { name: "停止操作" })).toHaveAttribute("aria-checked", "true");
  const sub = (await submenu(page).boundingBox())!;
  expect(sub.x).toBeGreaterThan(popup.x + popup.width);
  expect(sub.x + sub.width).toBeLessThan(640);
  expect(sub.y).toBeCloseTo((await display.boundingBox())!.y, 0);
  await expect.poll(() => latestRegions(page)).toMatchObject({
    panel: { left: popup.x / 640 },
    submenu: { left: sub.x / 640, top: sub.y / 400 },
  });
  await page.screenshot({path: testInfo.outputPath("floating-web-tools.png")});
  await page.evaluate(() => (window as any).fixture.dismissWebTools());
  await expect(panel(page)).toBeHidden();
  await expect(submenu(page)).toBeHidden();
  await expect.poll(() => latestRegions(page)).toMatchObject({ panel: null, submenu: null });
  const calls = await page.evaluate(() => (window as any).fixture.calls);
  expect(calls.filter((call: any) => ["desktop_viewer_tools_menu", "desktop_viewer_control"].includes(call.command))).toEqual([]);
});

test("the fullscreen flyout opens left when needed and supports keyboard navigation", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("test-viewer-tools-position", '{"x":0.95,"y":0.5}'));
  await page.setViewportSize({ width: 640, height: 400 });
  await page.goto(viewer);
  await selectTool(page, "Fullscreen");
  await openWebTools(page);
  const frameRate = panel(page).getByRole("menuitem", { name: "Frame rate" });
  await frameRate.focus();
  await page.keyboard.press("ArrowRight");
  await expect(submenu(page).getByRole("menuitemcheckbox", { name: "15 FPS" })).toBeFocused();
  const sub = (await submenu(page).boundingBox())!, main = (await panel(page).boundingBox())!;
  expect(sub.x).toBeGreaterThanOrEqual(8);
  expect(sub.x + sub.width).toBeLessThan(main.x);
  await page.keyboard.press("Escape");
  await expect(submenu(page)).toBeHidden();
  await expect(panel(page)).toBeVisible();
  await expect(frameRate).toBeFocused();
  await expect.poll(async () => (await latestRegions(page))?.submenu).toBeNull();
  await page.keyboard.press("ArrowRight");
  await submenu(page).getByRole("menuitemcheckbox", { name: "60 FPS" }).click();
  await expect(panel(page)).toBeHidden();
  await expect.poll(() => page.evaluate(() => (window as any).fixture.calls
    .filter((call: any) => call.command === "desktop_viewer_control").at(-1)?.args)).toEqual({ fps: 60 });
});

for (const language of ["en", "zh-CN"]) test(`pipeline measurements update without restarting video and reject obsolete generations (${language})`, async ({ page }) => {
  await page.goto(viewer + `?language=${language}`);
  await selectTool(page, language === "en" ? "Debug information" : "调试信息");
  const payload = {
    session_id: "viewer-session-fixture", generation: 1, visible: true, network_rtt_ms: 23.25,
    connection_path: "relay", remote_age_ms: 10,
    local: { received_frame_id: 32, submitted_frame_id: 32, presented_frame_id: 30,
      receive_fps_milli: 15000, present_fps_milli: 14000, bitrate_bps: 2500000,
      last_received_ms: 3, last_presented_ms: 80, pending_frames: 2, oldest_pending_ms: 81,
      submit_last_us: 1250, receive_to_present_last_us: 15600, stage: "presentation" },
    remote: { stage: "capture", stage_age_ms: 2, produced_frames: 33, sent_frame_id: 33,
      presented_frame_id: 30, capture: { wait_us: 15000, encode_us: 3200 },
      source_last_us: 20000, send_last_us: 500, presentation_ack_last_us: 35000, oldest_unpresented_ms: 81 },
  };
  await page.evaluate(value => (window as any).fixture.performance(value), payload);
  const panel = page.getByRole("complementary");
  await expect(panel).toContainText("15.0 / 14.0 FPS · 2.50 Mbps");
  await expect(panel).toContainText("15.0 ms / 3.2 ms");
  await expect(panel).toContainText("23.3 ms / 0.5 ms");
  await expect(panel).toContainText("32 / 32 / 30");
  await page.evaluate(value => (window as any).fixture.performance(value), { ...payload, generation: 99,
    local: { ...payload.local, received_frame_id: 999 } });
  await expect(panel).not.toContainText("999");
  const calls = await page.evaluate(() => (window as any).fixture.calls);
  expect(calls.filter((call: any) => call.command === "desktop_viewer_control")).toEqual([]);
  const overlay = calls.filter((call: any) => call.command === "desktop_viewer_overlay").at(-1).args.text;
  expect(new TextEncoder().encode(overlay).length).toBeLessThanOrEqual(2048);
  expect(overlay).toContain("32 / 32 / 30");
  await page.evaluate(value => (window as any).fixture.performance(value), { ...payload, remote_age_ms: 10000 });
  await expect(panel).not.toContainText("15.0 ms / 3.2 ms");
  await expect(panel).toContainText("1.3 ms / 15.6 ms");
  await selectTool(page, language === "en" ? "Debug information" : "调试信息");
  await expect(panel).toBeHidden();
  const overlayCount = await page.evaluate(() => (window as any).fixture.calls.filter((call: any) => call.command === "desktop_viewer_overlay").length);
  await page.evaluate(value => (window as any).fixture.performance(value), payload);
  await expect(page.locator(".remote-desktop-statistics")).toContainText("15.0 ms / 3.2 ms");
  expect(await page.evaluate(() => (window as any).fixture.calls.filter((call: any) => call.command === "desktop_viewer_overlay").length)).toBe(overlayCount);
});

test("clipboard (text and images) sync toggles independently without restarting video or input", async ({ page }) => {
  await page.goto(viewer);
  const disable = "Disable clipboard sync", enable = "Enable clipboard sync";
  expect(await getTool(page, disable)).toMatchObject({ checked: true });
  await selectTool(page, disable);
  expect(await getTool(page, enable)).toMatchObject({ checked: false });
  expect(await getTool(page, "Stop control")).toMatchObject({ enabled: true });
  await selectTool(page, enable);
  expect(await getTool(page, disable)).toMatchObject({ checked: true });
  const calls = await page.evaluate(() => (window as any).fixture.calls.filter((call: any) => call.command === "desktop_viewer_control"));
  expect(calls.map((call: any) => call.args)).toEqual([{ clipboardEnabled: false }, { clipboardEnabled: true }]);
});

test("Android clipboard reports an unavailable feature instead of an upgrade requirement", async ({ page }) => {
  await page.goto(viewer + "?language=zh-CN&os=android");
  await page.evaluate(() => (window as any).fixture.clipboard("unsupported"));
  expect(await getTool(page, "Android 暂无剪贴板同步功能")).toMatchObject({ enabled: false });
});

test("clipboard failures and old peers remain visible without failing the desktop", async ({ page }) => {
  await page.goto(viewer + "?language=zh-CN");
  await page.evaluate(() => (window as any).fixture.clipboard("unsupported"));
  expect(await getTool(page, "剪贴板（文字、图片）：请升级远端程序")).toMatchObject({ enabled: false });
  expect(await getTool(page, "停止操作")).toMatchObject({ enabled: true });
  await page.evaluate(() => (window as any).fixture.clipboard("syncing"));
  expect(await getTool(page, "剪贴板：正在传输")).toMatchObject({ enabled: false });
  await page.evaluate(() => (window as any).fixture.clipboard("too_large"));
  await openWebTools(page);
  await panel(page).getByRole("menuitem", { name: "剪贴板", exact: true }).click();
  await expect(submenu(page)).toContainText("32 MiB");
  await ball(page).click();
  expect(await getTool(page, "停止操作")).toMatchObject({ enabled: true });
  await page.evaluate(() => (window as any).fixture.clipboard("paste_failed"));
  await expect(page.locator("header").getByRole("alert")).toContainText("未发送粘贴");
  await page.evaluate(() => (window as any).fixture.clipboard("active"));
  await expect(page.locator("header").getByRole("alert")).toHaveCount(0);
  expect(await getTool(page, "剪贴板（文字、图片）：同步中")).toMatchObject({ enabled: false });
});

for (const language of ["en", "zh-CN"]) test(`viewer close asks natively, cancellation keeps control and confirmation closes (${language})`, async ({ page }) => {
  await page.goto(viewer + `?language=${language}`);
  const close = page.getByRole("button", { name: language === "en" ? "Close window" : "关闭窗口", exact: true });
  await close.click();
  await expect.poll(() => page.evaluate(() => (window as any).fixture.closeDialogs)).toBe(1);
  expect(await page.evaluate(() => (window as any).fixture.closed)).toBe(false);
  await expect(ball(page)).toHaveAttribute("data-controlling", "true");
  await page.evaluate(() => { (window as any).fixture.closeAnswers = [true]; });
  await close.click();
  await expect.poll(() => page.evaluate(() => (window as any).fixture.closed)).toBe(true);
  const calls = await page.evaluate(() => (window as any).fixture.calls);
  expect(calls.filter((c: any) => c.command === "desktop_viewer_close").map((c: any) => c.args)).toEqual([{ english: language === "en" }, { english: language === "en" }]);
  expect(calls.filter((c: any) => ["plugin:window|close", "desktop_viewer_control"].includes(c.command))).toEqual([]);
});

test("native close and repeated clicks share one pending confirmation and can retry a failed dialog", async ({ page }) => {
  await page.goto(viewer);
  await expect.poll(() => page.evaluate(() => (window as any).fixture.calls.some((c: any) => c.command === "desktop_viewer_start"))).toBe(true);
  await page.evaluate(() => { (window as any).fixture.holdClose = true; (window as any).fixture.nativeClose(); });
  await expect.poll(() => page.evaluate(() => (window as any).fixture.closeDialogs)).toBe(1);
  await page.getByRole("button", { name: "Close window", exact: true }).click();
  await page.evaluate(() => (window as any).fixture.nativeClose());
  expect(await page.evaluate(() => (window as any).fixture.closeDialogs)).toBe(1);
  await page.evaluate(() => { const f = (window as any).fixture; f.rejectClose = true; f.holdClose = false; f.releaseClose(); });
  await expect(page.locator("header").getByRole("alert")).toHaveText("Could not open the confirmation dialog. Please try again.");
  await page.evaluate(() => { const f = (window as any).fixture; f.rejectClose = false; f.closeAnswers = [true]; f.nativeClose(); });
  await expect.poll(() => page.evaluate(() => (window as any).fixture.closed)).toBe(true);
  await expect(page.locator("header").getByRole("alert")).toHaveCount(0);
});

for (const theme of ["light", "dark"]) test(`Chinese floating tools fit the minimum window (${theme})`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await page.goto(viewer + `?language=zh-CN&theme=${theme}`);
  expect(await getTool(page, "停止操作")).toMatchObject({ enabled: true });
  expect(await getTool(page, "Ctrl + Alt + Delete")).toMatchObject({ enabled: true });
  await expect(page.getByRole("button", { name: "关闭窗口", exact: true })).toBeInViewport();
  await selectTool(page, "调试信息");
  await expect(page.getByRole("complementary", { name: "调试信息" })).toBeVisible();
  expect(await page.getByRole("complementary", { name: "调试信息" }).evaluate(node => node.getBoundingClientRect().top)).toBeGreaterThanOrEqual(42);
  expect(await page.locator("html").evaluate(node => node.scrollWidth)).toBe(640);
  await page.screenshot({ path: testInfo.outputPath(`toolbar-${theme}.png`) });
});

test("the titlebar keeps window actions and has one tools entry left of the connection status", async ({ page }) => {
  await page.goto(viewer);
  const header = page.locator(".titlebar");
  await expect(header.getByRole("combobox")).toHaveCount(0);
  await expect(header.getByRole("button", { name: /Stop control|Debug information|Fullscreen/ })).toHaveCount(0);
  await expect(header.getByRole("button", { name: "Remote desktop tools", exact: true })).toHaveAttribute("aria-haspopup", "menu");
  await expect(page.locator(".remote-desktop-tools-ball")).toHaveCount(0);
  const trigger = (await ball(page).boundingBox())!;
  const status = (await page.getByRole("status").boundingBox())!;
  expect(trigger.x + trigger.width).toBeLessThan(status.x);
  expect(await getTool(page, "Stop control")).toMatchObject({ checked: true });
  const panel = page.getByRole("complementary", { name: "Debug information" });
  expect(await getTool(page, "Debug information")).toMatchObject({ checked: false });
  await expect(panel).toBeHidden();
  await selectTool(page, "Debug information"); await expect(panel).toBeVisible();
  expect(await getTool(page, "Debug information")).toMatchObject({ checked: true });
  await expect(panel).toContainText("viewer-session-fixture");
  await expect(panel).toContainText("Connection path"); await expect(panel).toContainText("P2P");
  await expect(panel).toContainText("Encoder target (not measured)");
  await selectTool(page, "Debug information"); await expect(panel).toBeHidden();
  const calls = await page.evaluate(() => (window as any).fixture.calls);
  expect(calls.filter((call: any) => call.command === "desktop_viewer_control")).toEqual([]);
  expect(calls.filter((call: any) => call.command === "desktop_viewer_overlay").at(-1).args.text).toBe("");
  await header.getByRole("button", { name: "Maximize", exact: true }).click();
  await header.getByRole("button", { name: "Minimize", exact: true }).click();
  await page.setViewportSize({ width: 640, height: 400 });
  await expect(header.getByRole("button", { name: "Close window", exact: true })).toBeInViewport();
  await expect(ball(page)).toBeInViewport();
  expect(await page.locator("html").evaluate(node => node.scrollWidth)).toBe(640);
});

test("fullscreen keeps the floating tools and Esc restores the titlebar", async ({ page }) => {
  await page.goto(viewer);
  await selectTool(page, "Fullscreen");
  await expect(page.locator("header")).toBeHidden();
  await expect(page.locator(".remote-desktop")).toHaveClass(/remote-desktop-fullscreen/);
  await expect(ball(page)).toBeInViewport();
  await expect.poll(async () => (await latestRegions(page))?.ball).toEqual(expect.objectContaining({ left: expect.any(Number) }));
  expect(await getTool(page, "Exit fullscreen (Esc)")).toMatchObject({ enabled: true });
  await selectTool(page, "Exit fullscreen (Esc)");
  await expect(page.locator("header")).toBeVisible();
  await expect.poll(async () => (await latestRegions(page))?.ball).toBeNull();
  await selectTool(page, "Fullscreen");
  await expect(page.locator("header")).toBeHidden();
  await openWebTools(page);
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await expect(page.locator("header")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator("header")).toBeVisible();
  expect(await getTool(page, "Fullscreen")).toMatchObject({ enabled: true });
  expect(await page.evaluate(() => (window as any).fixture.calls.filter((c: any) => c.command === "desktop_viewer_control"))).toEqual([]);
});

test("native-focus Escape and fullscreen failure synchronize the same local state", async ({ page }) => {
  await page.goto(viewer); await selectTool(page, "Fullscreen");
  await expect(page.locator("header")).toBeHidden();
  await page.evaluate(() => (window as any).fixture.nativeEscape());
  await expect(page.locator("header")).toBeVisible();
  await page.evaluate(() => { (window as any).fixture.rejectFullscreen = true; });
  await selectTool(page, "Fullscreen");
  await expect(page.locator("header")).toBeVisible();
  await expect(page.locator("header").getByRole("alert")).toContainText("Could not switch fullscreen mode.");
});

for (const native of [false, true]) test(`Esc wins over a delayed fullscreen reply (native focus: ${native})`, async ({ page }) => {
  await page.goto(viewer);
  expect(await getTool(page, "Stop control")).toMatchObject({ enabled: true });
  await expect.poll(() => page.evaluate(() => (window as any).fixture.calls.some((c: any) => c.command === "desktop_viewer_fullscreen"))).toBe(true);
  await page.evaluate(() => { (window as any).fixture.holdFullscreen = true; });
  await selectTool(page, "Fullscreen");
  await expect(page.locator("header")).toBeHidden();
  if (native) await page.evaluate(() => (window as any).fixture.nativeEscape());
  else await page.keyboard.press("Escape");
  await page.evaluate(() => {
    const f = (window as any).fixture;
    f.holdFullscreen = false; f.releaseFullscreen();
  });
  await expect(page.locator("header")).toBeVisible();
  await expect(page.locator(".remote-desktop")).not.toHaveClass(/remote-desktop-fullscreen/);
});

for (const os of ["windows", "linux", "macos", "android", "unknown"]) test(`secure attention is literal text and Windows-only (${os})`, async ({ page }) => {
  await page.goto(viewer + `?os=${os}`);
  const sas = await getTool(page, "Ctrl + Alt + Delete");
  if (os !== "windows") { expect(sas).toBeUndefined(); return; }
  expect(sas).toMatchObject({ enabled: true });
  await selectTool(page, "Ctrl + Alt + Delete");
  expect(await page.evaluate(() => (window as any).fixture.calls.filter((c: any) => c.command === "desktop_viewer_control").map((c: any) => c.args))).toEqual([{ secureAttention: true }]);
});

test("decoder and capture target details use reported values without inventing measured rates", async ({ page }) => {
  await page.goto(viewer); await selectTool(page, "Debug information");
  for (const [kind, label] of [["d3d11_hardware", "Hardware decoding"], ["openh264_software", "Software decoding"], ["videotoolbox_hardware", "Hardware decoding"]]) {
    await page.evaluate(value => (window as any).fixture.decoder(value), kind);
    await expect(page.locator(".remote-desktop-decoder")).toContainText(label);
    expect(await page.locator("header").evaluate(node => node.getBoundingClientRect().height)).toBe(42);
  }
  await page.evaluate(() => (window as any).fixture.recover());
  await expect(page.locator(".remote-desktop-decoder")).toHaveText("Not reported");
  await expect(page.getByRole("status")).toHaveText("Restoring desktop");
});

test("controls keep stable screen IDs and the user can leave input stopped across screen changes", async ({ page }) => {
  await page.goto(viewer);
  expect(await getTool(page, "30 FPS")).toMatchObject({ checked: true });
  await selectTool(page, "Stop control");
  await expect.poll(async () => (await getTool(page, "Enable control"))?.enabled).toBe(true);
  await selectTool(page, "Portrait · 1080 × 1920");
  await expect(page.getByRole("status")).toHaveText("Connected (P2P)");
  expect(await getTool(page, "Enable control")).toMatchObject({ checked: false });
  await expect.poll(async () => (await getTool(page, "Portrait · 1080 × 1920"))?.checked).toBe(true);
  await selectTool(page, "60 FPS");
  await expect(page.getByRole("status")).toHaveText("Connected (P2P)");
  await expect.poll(async () => (await getTool(page, "60 FPS"))?.checked).toBe(true);
  expect(await getTool(page, "Enable control")).toMatchObject({ checked: false });
  await selectTool(page, "15 FPS");
  await expect(page.getByRole("status")).toHaveText("Connected (P2P)");
  await expect.poll(async () => (await getTool(page, "15 FPS"))?.checked).toBe(true);
  const calls = await page.evaluate(() => (window as any).fixture.calls.filter((c: any) => c.command === "desktop_viewer_control").map((c: any) => c.args));
  expect(calls).toEqual([{ inputEnabled: false }, { screen: "adapter:left" }, { fps: 60 }, { fps: 15 }]);
});

test("input remains gated by the first presented frame and unsupported peers", async ({ page }) => {
  await page.goto(viewer + "?ready=0");
  expect(await getTool(page, "Enable control")).toMatchObject({ enabled: false });
  await page.evaluate(() => (window as any).fixture.ready(true));
  expect(await getTool(page, "Stop control")).toMatchObject({ checked: true });
  await page.evaluate(() => (window as any).fixture.ready(true, false));
  expect(await getTool(page, "Enable control")).toMatchObject({ enabled: false });
  expect(await getTool(page, "Ctrl + Alt + Delete")).toMatchObject({ enabled: false });
});

test("control errors remain above native surface and capture failure can reconnect", async ({ page }) => {
  await page.goto(viewer); await page.evaluate(() => { (window as any).fixture.reject = true; });
  await selectTool(page, "30 FPS");
  await expect(page.locator("header").getByRole("alert")).toContainText("The device is handling another operation.");
  await page.evaluate(() => { (window as any).fixture.reject = false; (window as any).fixture.fail(); });
  await expect(page.locator(".remote-desktop-placeholder").getByRole("alert")).toContainText("The remote display is temporarily unavailable.");
  await page.getByRole("button", { name: "Reconnect" }).click();
  await expect(page.getByRole("status")).toHaveText("Connected (P2P)");
  expect(await getTool(page, "Stop control")).toMatchObject({ enabled: true });
});

test("assistance requires explicit completion and cannot complete during recovery", async ({ page }) => {
  await page.goto("http://127.0.0.1:1429/tests/remote-desktop.html");
  await page.evaluate(() => { (window as any).fixture.assistance = [{ assistance_id: "first", status: "active", request: { expected_action: "Inspect generated UI" } }]; });
  const complete = page.getByRole("button", { name: "Complete assistance: Inspect generated UI" });
  await expect(complete).toBeVisible();
  expect(await page.evaluate(() => (window as any).fixture.calls.filter((c: any) => c.command === "desktop_viewer_assistance_complete").length)).toBe(0);
  await page.evaluate(() => (window as any).fixture.recover());
  await expect(complete).toBeDisabled();
  await page.evaluate(() => { (window as any).fixture.fail(); });
  await page.getByRole("button", { name: "Reconnect" }).click();
  await expect(complete).toBeEnabled();
  await complete.click();
  await expect(complete).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).fixture.calls.filter((c: any) => c.command === "desktop_viewer_assistance_complete").map((c: any) => c.args))).toEqual([{ id: "first" }]);
});
test("shared viewer identifies the request being completed and preserves the next request", async ({ page }) => {
  await page.goto("http://127.0.0.1:1429/tests/remote-desktop.html");
  await page.evaluate(() => { (window as any).fixture.assistance = [
    { assistance_id: "first", status: "active", request: { expected_action: "Inspect first dialog" } },
    { assistance_id: "second", status: "active", request: { expected_action: "Inspect second dialog" } },
  ]; });
  await page.getByRole("button", { name: "Complete assistance (2): Inspect first dialog" }).click();
  await expect(page.getByRole("button", { name: "Complete assistance: Inspect second dialog" })).toBeVisible();
  expect(await page.evaluate(() => (window as any).fixture.calls.filter((c: any) => c.command === "desktop_viewer_assistance_complete").map((c: any) => c.args))).toEqual([{ id: "first" }]);
});

test("replacement assistance can complete while an old completion is pending", async ({ page }) => {
  await page.goto("http://127.0.0.1:1429/tests/remote-desktop.html");
  await page.evaluate(() => {
    const f = (window as any).fixture;
    f.assistance = [{ assistance_id: "old", status: "active", request: { expected_action: "Old request" } }];
    f.holdCompletion = ["old"];
  });
  await page.getByRole("button", { name: "Complete assistance: Old request" }).click();
  await page.evaluate(() => { (window as any).fixture.assistance = [{ assistance_id: "new", status: "active", request: { expected_action: "New request" } }]; });
  const replacement = page.getByRole("button", { name: "Complete assistance: New request" });
  await expect(replacement).toBeEnabled();
  await replacement.click();
  await expect(replacement).toHaveCount(0);
  await page.evaluate(() => (window as any).fixture.deferredCompletion.old.resolve());
  await expect(page.locator(".remote-desktop-assistance")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).fixture.calls.filter((c: any) => c.command === "desktop_viewer_assistance_complete").map((c: any) => c.args.id))).toEqual(["old", "new"]);
});

test("late failure of an old completion cannot replace the new request status", async ({ page }) => {
  await page.goto("http://127.0.0.1:1429/tests/remote-desktop.html");
  await page.evaluate(() => {
    const f = (window as any).fixture;
    f.assistance = [{ assistance_id: "old", status: "active", request: { expected_action: "Old request" } }];
    f.holdCompletion = ["old"];
  });
  await page.getByRole("button", { name: "Complete assistance: Old request" }).click();
  await page.evaluate(() => { (window as any).fixture.assistance = [{ assistance_id: "new", status: "active", request: { expected_action: "New request" } }]; });
  const replacement = page.getByRole("button", { name: "Complete assistance: New request" });
  await expect(replacement).toBeVisible();
  await page.evaluate(() => (window as any).fixture.deferredCompletion.old.reject("Old request expired"));
  await expect(replacement).toBeEnabled();
  await expect(page.locator("header").getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveText("Connected (P2P)");
});

test("current completion failure stays visible above the native surface and can retry", async ({ page }) => {
  await page.goto("http://127.0.0.1:1429/tests/remote-desktop.html");
  await page.evaluate(() => {
    const f = (window as any).fixture;
    f.assistance = [{ assistance_id: "current", status: "active", request: { expected_action: "Current request" } }];
    f.holdCompletion = ["current"];
  });
  const complete = page.getByRole("button", { name: "Complete assistance: Current request" });
  await complete.click();
  await expect(complete).toBeDisabled();
  await page.evaluate(() => (window as any).fixture.deferredCompletion.current.reject("Could not complete current request"));
  await expect(page.locator("header").getByRole("alert")).toHaveText("Could not update the assistance request. Check its status before trying again.");
  await expect(complete).toBeEnabled();
  await page.evaluate(() => { (window as any).fixture.holdCompletion = []; });
  await complete.click();
  await expect(complete).toHaveCount(0);
  await expect(page.locator("header").getByRole("alert")).toHaveCount(0);
  expect(await getTool(page, "Stop control")).toMatchObject({ checked: true });
});

test("desktop connected status displays and updates the actual connection path", async ({ page }) => {
  await page.goto("http://127.0.0.1:1429/tests/remote-desktop.html");
  await expect(page.getByText("Connected (P2P)", {exact:true})).toBeVisible();
  await page.evaluate(() => { (window as any).fixture.emit({phase:"viewing",connection_path:"relay"}); });
  await expect(page.getByText("Connected (Relay)", {exact:true})).toBeVisible();
});
