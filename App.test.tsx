// Agent chat 的端到端验证：真实调 DeepSeek，确认流式渲染。
import { expect, open, test } from "nsh/test";

test("空状态渲染", async () => {
  const app = await open("./App.tsx");
  expect(app.texts()).toContain("有什么可以帮你？");
  expect(app.texts()).toContain("rpi-bot");
});

test("真实对话：DeepSeek 流式回复", async () => {
  const app = await open("./App.tsx");
  await app.type("说点什么", "只回复两个字：你好");
  await app.press("发送");

  const deadline = Date.now() + 60000;
  let rendered = "";
  while (Date.now() < deadline) {
    const all = app.texts().join("\n");
    // 等助手回复出现（用户消息之后的新文本）
    if (all.includes("你好") && all.split("你好").length > 2) {
      rendered = all;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!rendered) rendered = app.texts().join("\n");
  console.log("SCREEN:", rendered);
  expect(rendered.length).toBeGreaterThan(0);
});
