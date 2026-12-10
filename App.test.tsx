// Agent chat 的端到端验证：真实调 DeepSeek，确认流式渲染。
import { expect, open, test } from "nsh/test";

test("空状态：Bot 名 + 建议卡", async () => {
  const app = await open("./App.tsx");
  const texts = app.texts();
  // 默认 Bot 是「研究员」，副标题与建议卡都应渲染
  expect(texts).toContain("研究员");
  expect(texts).toContain("把好奇变成答案");
  expect(texts).toContain("查一下最新资料");
  expect(texts).toContain("Deepseek Flash");
});

test("真实对话：DeepSeek 流式回复", async () => {
  const app = await open("./App.tsx");
  await app.type("给 研究员 发消息", "只回复两个字：你好");
  await app.press("发送");

  const deadline = Date.now() + 60000;
  let rendered = "";
  while (Date.now() < deadline) {
    const all = app.texts().join("\n");
    // 用户消息 + 助手回复：屏幕上应出现两次「你好」
    if (all.split("你好").length > 2) {
      rendered = all;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!rendered) rendered = app.texts().join("\n");
  console.log("SCREEN:", rendered);
  expect(rendered.split("你好").length).toBeGreaterThan(2);
});
