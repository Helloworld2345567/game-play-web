import { expect, test, type Page } from "@playwright/test";
import { leaveRoomIfPresent } from "./room-cleanup";

test("start and control a local race without opening a room", async ({ page }) => {
  let created = false;
  page.on("request", request => {
    if (request.url().endsWith("/api/rooms")) created = true;
  });
  await page.setViewportSize({ width: 1152, height: 600 });
  await page.goto("/");
  await page.getByRole("button", { name: /海岸飞驰/ }).click();
  await page.getByRole("button", { name: "邀请码加入" }).click();
  await page.getByLabel("邀请码或房间链接").fill("../invalid");
  await page.getByRole("button", { name: "加入房间" }).click();
  await expect(page.getByRole("alert")).toContainText("16 位");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /单人挑战/ }).click();
  const boost = page.getByRole("button", { name: "氮气" });
  await expect(boost).toBeEnabled({ timeout: 8000 });
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Space");
  await expect(boost).toBeDisabled();
  const scale = () => page.locator("canvas").evaluate((canvas: HTMLCanvasElement) => canvas.getContext("2d")!.getTransform().a);
  const originalScale = await scale();
  await page.getByRole("button", { name: "关闭音效" }).click();
  await expect(page.getByRole("button", { name: "开启音效" })).toBeVisible();
  await page.keyboard.press("p");
  await expect(page.getByText("已暂停")).toBeVisible();
  await page.keyboard.press("p");
  await expect(page.getByText("已暂停")).toHaveCount(0);
  expect(await scale()).toEqual(originalScale);
  await page.getByText("返回菜单").click();
  await expect(page.getByRole("button", { name: /创建房间/ })).toBeVisible();
  expect(created).toBe(false);
});

for (const count of [2, 3, 4]) {
  test(`${count} drivers enter by invitation, start together and keep their seats`, async ({ browser }) => {
    test.setTimeout(count === 4 ? 135_000 : 45_000);
    const pages: Page[] = [];
    const guest = async (name: string) => {
      const page = await browser.newPage({ viewport: { width: 1100, height: 780 } });
      pages.push(page);
      await page.addInitScript(name => {
        localStorage.setItem("ym0v0.display-name", name);
        localStorage.setItem("ym0v0.display-name-confirmed", "1");
      }, name);
      return page;
    };
    try {
      const host = await guest("车手1");
      await host.goto("/");
      await host.getByRole("button", { name: /海岸飞驰/ }).click();
      await host.getByRole("button", { name: /创建房间/ }).click();
      await host.getByRole("radio", { name: `${count} 人` }).check();
      await host.getByRole("button", { name: `创建 ${count} 人房间` }).click();
      const invite = host.getByLabel("邀请码", { exact: true });
      await expect(invite).toBeVisible({ timeout: 12000 });
      const code = await invite.innerText();
      expect(code).toMatch(/^[\w-]{16}$/u);
      for (let i = 1; i < count; i++) {
        const page = await guest(`车手${i + 1}`);
        await page.goto("/racing");
        await page.getByRole("button", { name: "邀请码加入" }).click();
        await page.getByLabel("邀请码或房间链接").fill(i === 2 ? host.url() : code);
        await page.getByRole("button", { name: "加入房间" }).click();
        await expect(page).toHaveURL(host.url());
        await expect(page.locator(".seat-card.is-self")).toContainText(`车手${i + 1}`);
      }
      await Promise.all(pages.map(page => page.getByRole("button", { name: "准备发车" }).click()));
      await expect(host.getByRole("button", { name: "氮气" })).toBeEnabled({ timeout: 9000 });
      await host.keyboard.press("Space");
      await host.keyboard.press("ArrowRight");
      await pages[1]!.reload();
      await expect(pages[1]!.locator('[data-seat="seat-b"].is-self')).toContainText("车手2");
      await expect(pages[1]!.getByRole("button", { name: "向左换道" })).toBeEnabled();
      if (count !== 4) return;

      const spectator = await guest("观众");
      await spectator.goto(host.url());
      await expect(spectator.getByText("正在观战")).toBeVisible();
      await expect(spectator.getByLabel("四车道海岸公路")).toBeVisible();
      await expect(spectator.getByRole("button", { name: "氮气" })).toHaveCount(0);
      await expect(host.getByText("比赛结果")).toBeVisible({ timeout: 95000 });
      const podium = await host.locator(".race-overlay li strong").allTextContents();
      expect(podium).toHaveLength(4);
      for (const page of pages) {
        await expect(page.locator(".race-overlay li strong")).toHaveText(podium);
      }
      for (const page of pages.slice(0, count)) {
        await page.getByRole("button", { name: "再来一局" }).click();
        await expect(host.locator(".seat-card").filter({ hasText: "已准备" }))
          .toHaveCount(page === pages[count - 1] ? 0 : pages.indexOf(page) + 1);
      }
      await expect(host.getByRole("button", { name: "准备发车" })).toBeVisible();
    } finally {
      await Promise.all(pages.map(leaveRoomIfPresent));
      await Promise.all(pages.map(page => page.close()));
    }
  });
}
