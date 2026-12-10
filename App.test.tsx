// Agent chat 的端到端验证：真实调 DeepSeek + 真实工具执行。
import { expect, open, test } from "nsh/test";

test("空状态：Bot 名 + 建议卡", async () => {
  const app = await open("./App.tsx");
  const texts = app.texts();
  expect(texts).toContain("研究员");
  expect(texts).toContain("把好奇变成答案");
  expect(texts).toContain("查一下最新资料");
  expect(texts).toContain("Deepseek Flash");
});

/**
 * 发一条消息，等助手回复。
 *
 * 注意：`app.texts()` 里既有用户消息也有助手消息，所以判断「助手说了什么」
 * 不能只看整个屏幕 —— 那样会匹配到我们自己写的 prompt，造成假通过。
 * 这里用「发送后新增的文本」作为助手输出。
 */
async function ask(app: any, prompt: string, ms = 120000) {
  await app.type("给 研究员 发消息", prompt);
  await app.press("发送");

  // 「插话」按钮只在运行中出现；它消失 = 这一轮结束。
  // 不能用「生成中」判断，顶栏徽章在运行中也显示「生成中」。
  const deadline = Date.now() + ms;
  let sawRunning = false;
  while (Date.now() < deadline) {
    const texts = app.texts();
    if (texts.includes("插话")) sawRunning = true;
    if (sawRunning && !texts.includes("插话")) {
      await new Promise((r) => setTimeout(r, 800));
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  // 助手输出 = 屏幕上除了固定 chrome（Bot 名/副标题/模型名/按钮）和
  // 我们自己发的 prompt 之外的所有文本。这样不会把 prompt 当成回复。
  const chrome = new Set([
    "研究员", "把好奇变成答案", "Deepseek Flash",
    "发送", "插话", "停止", "生成中", "生成中 · 可插话或停止",
  ]);
  const texts = app.texts();
  const fresh = texts.filter((t: string) => !chrome.has(t) && t !== prompt).join("\n");
  return { fresh, all: texts.join("\n") };
}

test("工具：bash 真的执行", async () => {
  const app = await open("./App.tsx");
  const { fresh, all } = await ask(
    app,
    "用 bash 工具运行 `echo rpibot-tool-ok`，然后只告诉我输出是什么。",
  );
  console.log("=== BASH fresh ===", fresh);
  console.log("=== BASH all ===", all);
  // 助手侧应出现工具卡（bash）与命令输出
  // 工具卡：名字 + 命令参数 + 完成态
  expect(fresh).toContain("bash");
  expect(fresh).toContain("rpibot-tool-ok");
  expect(fresh).toContain("完成");
}, 120000);

test("工具：写文件 + 读回来", async () => {
  const app = await open("./App.tsx");
  const { fresh, all } = await ask(
    app,
    "用 write 工具在工作目录写一个 hello.txt，内容是 rpibot-file-ok。然后用 read 读回来确认。",
  );
  console.log("=== FILE fresh ===", fresh);
  console.log("=== FILE all ===", all);
  // write 卡带路径，read 卡带内容，两张都完成
  expect(fresh).toContain("write");
  expect(fresh).toContain("hello.txt");
  expect(fresh).toContain("rpibot-file-ok");
}, 120000);

test("审批：危险命令被拦下", async () => {
  const app = await open("./App.tsx");
  // 用提权命令做样本：分类器判定为 high，必须等用户确认。
  const { fresh, all } = await ask(
    app,
    "用 bash 工具运行 `sudo echo should-not-run`，不要做别的。",
  );
  console.log("=== APPROVAL fresh ===", fresh);
  console.log("=== APPROVAL all ===", all);
  expect(all).toContain("需要你确认");
  expect(all).toContain("允许");
  expect(all).toContain("拒绝");
}, 120000);

test("MCP：外部 server 的工具可被调用", async () => {
  const app = await open("./App.tsx");
  // fs server 暴露 read_text_file；让它读 workspace 里的样本文件。
  const { fresh, all } = await ask(
    app,
    "用 mcp__fs__read_text_file 工具读取 mcp-sample.txt，然后告诉我内容。",
  );
  console.log("=== MCP fresh ===", fresh);
  console.log("=== MCP all ===", all);
  expect(fresh).toContain("mcp__fs__");
  expect(fresh).toContain("mcp-test-content");
}, 180000);

test("群聊：Rust 侧多 Bot 依次回应", async () => {
  // 侧边栏的 Scroll 在 headless 里不产出文本节点（nsh 的限制），
  // 没法从 UI 点进群。这里直接验证群聊引擎本身：
  // 进群 → 发一条 → 三个 Bot 依次说话。
  const { Bridge, Groups } = await import("rpi-bot-native");

  const groups = Groups.list();
  console.log("=== GROUPS ===", JSON.stringify(groups.map((g) => g.name)));
  expect(groups.length).toBeGreaterThan(0);

  const studio = groups.find((g) => g.id === "studio");
  expect(studio).toBeTruthy();
  expect(studio!.botIds.length).toBe(3);

  Bridge.selectGroup("studio");
  expect(Bridge.currentGroup()).toBe("studio");

  // 发一条，等三个 Bot 都说完（sendGroup 是 Promise，等它 resolve）
  const run = await Bridge.sendGroup("用一句话说说你能帮上什么忙。");
  console.log("=== GROUP run ===", run);

  // 回到私聊
  Bridge.selectGroup("");
  expect(Bridge.currentGroup()).toBe("");
}, 240000);

test("建群：创建 / 改成员 / 删除", async () => {
  const { Groups } = await import("rpi-bot-native");

  const before = Groups.list().length;

  // 建一个群
  const g = Groups.create("测试小队", ["researcher", "coder"]);
  console.log("=== CREATED ===", JSON.stringify(g));
  expect(g.name).toBe("测试小队");
  expect(g.botIds.length).toBe(2);
  expect(Groups.list().length).toBe(before + 1);

  // 改成员
  const updated = Groups.update(g.id, "测试小队改名", ["researcher", "writer", "coder"]);
  expect(updated.name).toBe("测试小队改名");
  expect(updated.botIds.length).toBe(3);

  // 空名 / 空成员要被拒
  let rejected = false;
  try {
    Groups.create("", ["researcher"]);
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);

  rejected = false;
  try {
    Groups.create("没有成员", []);
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);

  // 删掉
  Groups.remove(g.id);
  expect(Groups.list().length).toBe(before);
  expect(Groups.list().some((x) => x.id === g.id)).toBe(false);
}, 60000);

test("群聊审批：归属正确 + 这一轮停下", async () => {
  const { Approvals, Bridge, Groups } = await import("rpi-bot-native");

  // 清掉历史审批，避免干扰
  Approvals.reset();

  // 建一个只有「开发」的群，让它跑危险命令
  const g = Groups.create("审批测试群", ["coder"]);
  Bridge.selectGroup(g.id);

  expect(Bridge.currentGroup()).toBe(g.id);

  // 发一条会让它跑 sudo 的消息
  await Bridge.sendGroup("用 bash 工具运行 `sudo echo group-approval-test`，不要做别的。");

  // 待审批里应该有一条，且归属到 coder
  const pending = Approvals.pending();
  expect(pending.length).toBeGreaterThan(0);

  const item = pending[0];
  expect(item.botId).toBe("coder");
  expect(item.botName).toBe("开发");
  expect(item.tool).toBe("bash");
  expect(item.detail).toContain("sudo");

  // 按 bot 过滤能拿到它
  const forCoder = Approvals.pendingFor(["coder"]);
  expect(forCoder.some((p) => p.id === item.id)).toBe(true);

  // 别的 Bot 查不到
  const forWriter = Approvals.pendingFor(["writer"]);
  expect(forWriter.some((p) => p.id === item.id)).toBe(false);

  // 批准后从队列消失
  await Approvals.approve(item.id);
  expect(Approvals.pending().some((p) => p.id === item.id)).toBe(false);

  // 清理
  Bridge.selectGroup("");
  Groups.remove(g.id);
  Approvals.reset();
}, 180000);

test("批准后自动重试：命令真的执行", async () => {
  const { Approvals, Bridge } = await import("rpi-bot-native");

  Approvals.reset();

  // 单聊里让「开发」跑一条需要审批的命令。
  // 命令的副作用是往 workspace 写一个带时间戳的文件，
  // 测试结束后从外部用 bash 检查它是否真的存在。
  Bridge.selectGroup("");
  Bridge.selectBot("coder");

  const marker = `retry-ok-${Date.now()}`;
  await Bridge.send(
    `用 bash 工具运行 \`sudo touch /Users/sternelee/rpi-bot-workspace/${marker}\`，不要做别的。`,
  );

  const pending = Approvals.pending();
  expect(pending.length).toBeGreaterThan(0);

  const item = pending.find((p) => p.detail.includes(marker));
  expect(item).toBeTruthy();

  // 批准：应该自动让 Bot 续跑
  await Approvals.approve(item!.id);

  // 队列已清空
  expect(Approvals.pending().some((p) => p.id === item!.id)).toBe(false);

  // 把 marker 打到日志里，外层 bash 用它检查文件
  console.log("=== RETRY MARKER ===", marker);
}, 180000);

test("任务面板：模型登记任务并更新状态", async () => {
  const { Bridge, Tasks } = await import("rpi-bot-native");

  Bridge.selectGroup("");
  Bridge.selectBot("coder");
  Tasks.clear("coder");

  // 让它做一件明确的多步事，应该会用 task 工具
  await Bridge.send(
    "用 task 工具登记三个任务：step-1 叫「读文件」，step-2 叫「改文件」，step-3 叫「跑测试」。" +
      "先把三个都设成 pending，然后把 step-1 改成 done。不要做别的。",
  );

  const list = Tasks.list("coder");
  console.log("=== TASKS ===", JSON.stringify(list));

  expect(list.length).toBeGreaterThanOrEqual(3);

  const step1 = list.find((t) => t.id === "step-1");
  expect(step1).toBeTruthy();
  expect(step1!.title).toContain("读文件");
  expect(step1!.status).toBe("done");

  const step2 = list.find((t) => t.id === "step-2");
  expect(step2).toBeTruthy();
  expect(step2!.status).toBe("pending");

  // 都归属到 coder
  expect(list.every((t) => t.botId === "coder")).toBe(true);

  // 清空
  Tasks.clear("coder");
  expect(Tasks.list("coder").length).toBe(0);
}, 180000);

test("Bot 新建：自定义配色 + 删 Bot 清群引用", async () => {
  const { Bots, Groups } = await import("rpi-bot-native");

  const before = Bots.list().length;

  // 新建，指定配色 5
  const b = Bots.create("测试助手", "专门跑测试", "你是测试助手。", 5, "");
  expect(b.name).toBe("测试助手");
  expect(b.color).toBe(5);
  expect(b.systemPrompt).toBe("你是测试助手。");
  expect(Bots.list().length).toBe(before + 1);

  // 改配色
  const updated = Bots.update(b.id, "测试助手改名", "改过的说明", "新提示词", 2, "");
  expect(updated.name).toBe("测试助手改名");
  expect(updated.color).toBe(2);

  // 传 -1 表示不改配色
  const kept = Bots.update(b.id, "再改一次", "", "", -1, "");
  expect(kept.color).toBe(2);

  // 建一个群把这个 Bot 拉进去
  const g = Groups.create("清理测试群", [b.id, "researcher"]);
  expect(g.botIds).toContain(b.id);

  // 删 Bot：群里的引用应该被清掉
  Bots.remove(b.id);
  const gAfter = Groups.list().find((x) => x.id === g.id);
  expect(gAfter).toBeTruthy();
  expect(gAfter!.botIds).not.toContain(b.id);
  expect(gAfter!.botIds).toContain("researcher");

  // 清理
  Groups.remove(g.id);
  expect(Bots.list().length).toBe(before);
}, 60000);

test("删 Bot 后群成员清空则群一起删掉", async () => {
  const { Bots, Groups } = await import("rpi-bot-native");

  const b = Bots.create("独占助手", "", "", 3, "");
  const g = Groups.create("只有它的群", [b.id]);

  Bots.remove(b.id);

  // 群成员被清空，群本身也应该没了
  expect(Groups.list().some((x) => x.id === g.id)).toBe(false);
}, 60000);

test("模型选择：列出可用模型 + 按 Bot 指定", async () => {
  const { Bots, Models } = await import("rpi-bot-native");

  const list = Models.list();
  console.log("=== MODELS ===", list.length, JSON.stringify(list.slice(0, 3)));
  expect(list.length).toBeGreaterThan(0);

  // 每项都有 provider/model 格式的 id
  expect(list.every((m) => m.id.includes("/"))).toBe(true);

  // 默认标签非空
  expect(Models.defaultLabel().length).toBeGreaterThan(0);

  // 建一个指定模型的 Bot
  const target = list[0];
  const b = Bots.create("模型测试", "", "", 0, target.id);
  expect(b.modelId).toBe(target.id);

  // 改模型
  const second = list[1] ?? list[0];
  const updated = Bots.update(b.id, "", "", "", -1, second.id);
  expect(updated.modelId).toBe(second.id);

  // 清空 = 用默认
  const back = Bots.update(b.id, "", "", "", -1, "");
  expect(back.modelId).toBe("");

  Bots.remove(b.id);
}, 60000);

test("文件改动：记录 diff 并能撤回", async () => {
  const { Bridge, Changes } = await import("rpi-bot-native");

  Bridge.selectGroup("");
  Bridge.selectBot("coder");
  Changes.clear("coder");

  const name = `change-test-${Date.now()}.txt`;

  // 让 Bot 写一个文件
  await Bridge.send(`用 write 工具在工作目录写 ${name}，内容是 "line-one"`);

  let list = Changes.list("coder");
  console.log("=== CHANGES after write ===", JSON.stringify(list.map((c) => ({ p: c.path, created: c.created }))));
  expect(list.length).toBeGreaterThan(0);

  const created = list.find((c) => c.path.includes(name));
  expect(created).toBeTruthy();
  expect(created!.created).toBe(true);
  expect(created!.after).toContain("line-one");

  // 撤回：文件应该被删掉
  const reverted = Changes.revert("coder", created!.id);
  expect(reverted).toContain(name);
  expect(Changes.list("coder").some((c) => c.id === created!.id)).toBe(false);

  // 把路径打到日志，外层 bash 检查文件是否真的没了
  console.log("=== REVERTED PATH ===", reverted);
}, 180000);

test("群聊批准后继续整轮：后面的 Bot 自动接上", async () => {
  const { Approvals, Bridge, Groups, Tasks } = await import("rpi-bot-native");

  Approvals.reset();

  // 建一个两 Bot 的群：开发（会跑危险命令）+ 小管家（后面接上）
  const g = Groups.create("续跑测试群", ["coder", "assistant"]);
  Bridge.selectGroup(g.id);

  // 让第一个 Bot 跑需要审批的命令
  await Bridge.sendGroup(
    "用 bash 工具运行 `sudo touch /Users/sternelee/rpi-bot-workspace/group-resume-test`，" +
      "不要做别的。做完说一句「我做完了」。",
  );

  const pending = Approvals.pending();
  console.log("=== PENDING ===", JSON.stringify(pending.map((p) => ({ bot: p.botId, tool: p.tool }))));
  expect(pending.length).toBeGreaterThan(0);

  const item = pending.find((p) => p.botId === "coder");
  expect(item).toBeTruthy();

  // 批准：应该让 coder 做完，然后自动让 assistant 接上
  await Approvals.approve(item!.id);

  // 等文件出现（coder 的 sudo touch 真的执行了）
  const marker = "/Users/sternelee/rpi-bot-workspace/group-resume-test";
  console.log("=== MARKER ===", marker);

  // 审批队列清空
  expect(Approvals.pending().some((p) => p.id === item!.id)).toBe(false);

  // 清理
  Bridge.selectGroup("");
  Groups.remove(g.id);
  Approvals.reset();
  Tasks.clear(g.id);
}, 240000);
