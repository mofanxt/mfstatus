// 无需管理员会话。使用两种语言与非整点时区，避免检测页把示例值写死。
import assert from "node:assert/strict";
import {chromium} from "playwright";
import {join} from "node:path";

const base = new URL(process.env.MFSTATUS_URL || "http://127.0.0.1:8080").origin;
const browser = await chromium.launch({executablePath:process.env.CHROME_PATH || undefined});
try {
  for (const [locale, timezoneId, width, scheme] of [
    ["zh-TW","Asia/Taipei",1280,"light"], ["en-US","Asia/Kathmandu",320,"dark"]
  ]) {
    const ctx = await browser.newContext({locale, timezoneId, colorScheme:scheme, viewport:{width,height:920}});
    const page = await ctx.newPage(), errors=[];
    page.setDefaultTimeout(10000);
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(base + "/");
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    assert(await fits(), "首页横向溢出");
    const link = page.getByRole("link",{name:"地区检测"});
    assert.equal(await link.getAttribute("href"), "/region");
    const requests=[];
    page.on("request", req => requests.push(req));
    await link.click();
    await page.locator("#progress",{hasText:"检测完成"}).waitFor();
    assert.equal(page.url(), base + "/region");
    const text = selector => page.locator(selector).innerText();
    assert.equal(await text("#language"),locale);
    assert.equal(await text("#zone"),await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone));
    assert.equal(await text("#offset"), width===320 ? "UTC+05:45" : "UTC+08:00");
    assert((await text("#formats")).includes(locale));
    assert((await text("#initial")).startsWith(locale));
    assert((await text("#headers")).includes(locale));
    assert.equal(await page.locator("#flags tr").count(),2);
    assert(await page.locator("#flags img").evaluateAll(images => images.every(i=>i.naturalWidth>0)));
    assert(await fits(),"检测页横向溢出");
    assert.equal(await page.locator("html").getAttribute("data-theme"), scheme);
    assert(await page.locator(".theme-picker summary svg").first().isVisible());
    assert.equal(await page.locator("#flags tr td:last-child span").count(),4);
    if (process.env.MFSTATUS_SCREENSHOTS) await page.screenshot({path:join(process.env.MFSTATUS_SCREENSHOTS,"region-"+width+".png"),fullPage:true});
    await Promise.all([page.waitForNavigation(),page.locator("#retest").click()]);
    await page.locator("#progress",{hasText:"检测完成"}).waitFor();
    assert.equal(requests.filter(r => new URL(r.url()).pathname==="/api/region").length,2);
    assert(requests.every(r => new URL(r.url()).origin===base && r.method()==="GET"));
    console.log({locale,width,country:await text("#country"),theme:await page.locator("html").getAttribute("data-theme")});
    // 在本机模拟边缘节点的响应，确认只显示地区码且无结果时不会误报。
    if (new URL(base).hostname === "127.0.0.1") {
      await page.route("**/api/region", route=>route.fulfill({json:{country:"",language:locale},headers:{"cf-ray":"sample"}}));
      await page.route("**/cdn-cgi/trace", route=>route.fulfill({contentType:"text/plain",body:"ip=192.0.2.1\nloc=TW\n"}));
      await page.reload();
      await page.locator("#progress",{hasText:"检测完成"}).waitFor();
      assert((await text("#country")).includes("TW"));
      assert(!(await text("body")).includes("192.0.2.1"));
      await page.route("**/cdn-cgi/trace", route=>route.abort());
      await page.reload();
      await page.locator("#progress",{hasText:"检测完成"}).waitFor();
      assert.equal(await text("#country"),"未知地区");
    }
    await page.route("**/api/region", route=>route.abort());
    await page.reload();
    await page.locator("#progress",{hasText:"无法读取"}).waitFor();
    assert.equal(await text("#language"),locale);
    assert.deepEqual(errors,[]);
    await ctx.close();
  }
} finally { await browser.close(); }
